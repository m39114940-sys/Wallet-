// Durable terminal transaction settlement log (Piece 18, Piece 19 lifecycle).
// One entry per terminal transaction that has a fee hold. The live snapshot
// uses the Piece 16 atomic store helper and an identity-bound high-water
// sidecar. Terminal records older than the retention depth can be compacted
// into sealed, hash-chained audit segments.
import {
  atomicWriteFile,
  atomicWriteHighWater,
  highWaterPath,
  loadHighWater,
  readRegularFileText,
  sha256Hex,
  storageVerificationSummary,
  verifyHighWater,
} from "./atomic-store-file.js";
import {
  DURABLE_STORE_LIMITS,
  buildSealedManifest,
  loadSealedSegments,
  storeUsage,
  updateSegmentHead,
  writeSealedManifest,
} from "./durable-store-lifecycle.js";
import { parseJsonWithoutDuplicateKeys } from "./strict-json.js";

const STORE = "tx-settlement-log";
const VERSION = 1;
const MAX_BYTES = DURABLE_STORE_LIMITS.maxTxSettlementBytes.fallback;
const MAX_ENTRIES = DURABLE_STORE_LIMITS.maxTxSettlementEntries.fallback;
const HASH_64 = /^[0-9a-f]{64}$/;
const AMOUNT = /^(0|[1-9][0-9]*)$/;
const OUTCOMES = new Set(["Committed", "ExecutionFailed", "Expired", "Cancelled", "NetworkFailure", "Rejected"]);
const COMPACTABLE_OUTCOMES = new Set(["Committed", "Rejected", "Expired", "Cancelled"]);
const ENTRY_KEYS = [
  "seq", "txId", "holdId", "held", "admissionFee", "admissionReason",
  "executionFee", "executionReason", "charged", "refunded", "reason",
  "outcome", "height", "blockHash", "at",
];
const DOCUMENT_KEYS = ["version", "store", "identity", "sequence", "entries"];
const SEGMENT_PREFIX = "SETTLEMENT_LOG_SEGMENT";

const CODES = Object.freeze({
  highwaterMissing: "SETTLEMENT_LOG_SIDECAR_MISSING",
  highwaterCorrupt: "SETTLEMENT_LOG_SIDECAR_CORRUPT",
  highwaterTooLarge: "SETTLEMENT_LOG_SIDECAR_TOO_LARGE",
  identityMismatch: "SETTLEMENT_LOG_IDENTITY_MISMATCH",
  rollback: "SETTLEMENT_LOG_ROLLBACK",
  hashMismatch: "SETTLEMENT_LOG_HASH_MISMATCH",
  stateMissing: "SETTLEMENT_LOG_STATE_MISSING",
  budget: "SETTLEMENT_LOG_BUDGET_EXCEEDED",
  segmentWriteFailed: "SETTLEMENT_LOG_SEGMENT_WRITE_FAILED",
});

function fail(code, cause = undefined) {
  const error = new Error(code);
  error.code = code;
  if (cause !== undefined) error.cause = cause;
  return error;
}

function reason(value, nullable = false) {
  if (value === null) return nullable;
  return typeof value === "string" && value.length > 0 && value.length <= 128;
}

function amount(value) {
  return typeof value === "string" && AMOUNT.test(value) && BigInt(value) >= 0n;
}

function validateEntry(entry, { corrupt = false } = {}) {
  const bad = (code = "SETTLEMENT_LOG_CORRUPT") => {
    throw fail(corrupt ? "SETTLEMENT_LOG_CORRUPT" : code);
  };
  if (entry === null || typeof entry !== "object" || Array.isArray(entry) ||
      Object.keys(entry).sort().join("|") !== [...ENTRY_KEYS].sort().join("|")) bad();
  if (!Number.isSafeInteger(entry.seq) || entry.seq < 1) bad("SETTLEMENT_LOG_CORRUPT_SEQUENCE");
  if (typeof entry.txId !== "string" || !HASH_64.test(entry.txId)) bad();
  if (entry.holdId !== null && (typeof entry.holdId !== "string" || entry.holdId.length === 0 || entry.holdId.length > 128)) bad();
  if (!OUTCOMES.has(entry.outcome)) bad();
  if (!reason(entry.reason) || !reason(entry.admissionReason) || !reason(entry.executionReason)) bad();
  if (!amount(entry.held) || !amount(entry.admissionFee) || !amount(entry.executionFee) ||
      !amount(entry.charged) || !amount(entry.refunded)) bad();
  const held = BigInt(entry.held);
  const admission = BigInt(entry.admissionFee);
  const execution = BigInt(entry.executionFee);
  const charged = BigInt(entry.charged);
  const refunded = BigInt(entry.refunded);
  if (admission + execution !== charged || charged + refunded !== held) bad();
  if (entry.height !== null && (!Number.isSafeInteger(entry.height) || entry.height < 0)) bad();
  if (entry.blockHash !== null && (typeof entry.blockHash !== "string" || !HASH_64.test(entry.blockHash))) bad();
  if (!Number.isSafeInteger(entry.at) || entry.at < 0) bad();
}

function validateSettlementShape(entry, { corrupt = false } = {}) {
  const bad = (code = "SETTLEMENT_LOG_CORRUPT") => {
    throw fail(corrupt ? "SETTLEMENT_LOG_CORRUPT" : code);
  };
  if (entry === null || typeof entry !== "object" || Array.isArray(entry) ||
      typeof entry.txId !== "string" || !HASH_64.test(entry.txId)) bad();
  if (!OUTCOMES.has(entry.outcome)) bad();
  if (!reason(entry.reason) || !reason(entry.admissionReason) || !reason(entry.executionReason)) bad();
  for (const key of ["held", "admissionFee", "executionFee", "charged", "refunded"]) {
    if (!amount(entry[key])) bad();
  }
  const held = BigInt(entry.held);
  const admission = BigInt(entry.admissionFee);
  const execution = BigInt(entry.executionFee);
  const charged = BigInt(entry.charged);
  const refunded = BigInt(entry.refunded);
  if (admission + execution !== charged || charged + refunded !== held) bad();
  if (entry.holdId !== null && (typeof entry.holdId !== "string" || entry.holdId.length === 0 || entry.holdId.length > 128)) bad();
  if (entry.height !== null && (!Number.isSafeInteger(entry.height) || entry.height < 0)) bad();
  if (entry.blockHash !== null && (typeof entry.blockHash !== "string" || !HASH_64.test(entry.blockHash))) bad();
  if (!Number.isSafeInteger(entry.at) || entry.at < 0) bad();
}

export class TxSettlementLog {
  #path;
  #sidecar;
  #identity;
  #maxEntries;
  #maxBytes;
  #atomicWrite;
  #atomicWriteAnchor;
  #compressSegments;
  #entries = [];
  #byTxId = new Map();
  #segments = [];
  #segmentChainHead = null;
  #segmentOrdinal = 0;
  #sealedRecords = 0;
  #sequence = 0;
  #stateHash = null;
  #stateBytes = 0;
  #poisoned = null;
  #loaded = false;

  constructor(path, {
    identity,
    maxEntries = MAX_ENTRIES,
    maxBytes = MAX_BYTES,
    atomicWrite = atomicWriteFile,
    atomicWriteAnchor = atomicWriteHighWater,
    compressSegments = true,
  }) {
    if (typeof identity !== "string" || identity.length === 0) throw fail("SETTLEMENT_LOG_IDENTITY_MISMATCH");
    if (typeof compressSegments !== "boolean") throw fail("SETTLEMENT_LOG_COMPACT_CONFIG");
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) throw fail(CODES.budget);
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw fail(CODES.budget);
    if (typeof atomicWrite !== "function" || typeof atomicWriteAnchor !== "function") {
      throw fail("SETTLEMENT_LOG_WRITE_FAILED");
    }
    this.#path = path;
    this.#sidecar = highWaterPath(path);
    this.#identity = identity;
    this.#maxEntries = maxEntries;
    this.#maxBytes = maxBytes;
    this.#atomicWrite = atomicWrite;
    this.#atomicWriteAnchor = atomicWriteAnchor;
    this.#compressSegments = compressSegments;
  }

  get entries() { return this.#entries.map((entry) => ({ ...entry })); }
  get sequence() { return this.#sequence; }
  get stateHash() { return this.#stateHash; }
  get maxEntries() { return this.#maxEntries; }
  get maxBytes() { return this.#maxBytes; }
  get sealedSegments() { return this.#segments.map((segment) => ({ ...segment, entries: undefined })); }

  get usage() {
    return storeUsage(this.#entries.length, this.#stateBytes, this.#maxEntries, this.#maxBytes);
  }

  verificationSummary() {
    return storageVerificationSummary(STORE, this.#sequence, this.usage);
  }

  has(txId) { return this.#byTxId.has(txId); }
  get(txId) {
    const entry = this.#byTxId.get(txId);
    return entry === undefined ? null : { ...entry };
  }

  #document(entries, sequence) {
    return { version: VERSION, store: STORE, identity: this.#identity, sequence, entries };
  }

  load() {
    const sealed = loadSealedSegments(this.#path, {
      store: STORE,
      identity: this.#identity,
      prefix: SEGMENT_PREFIX,
      validateEntry(raw) {
        validateEntry(raw, { corrupt: true });
      },
    });
    const text = readRegularFileText(this.#path, {
      maxBytes: this.#maxBytes,
      tooLargeCode: CODES.budget,
      unsafeCode: "SETTLEMENT_LOG_UNSAFE_FILE",
      readCode: "SETTLEMENT_LOG_READ_FAILED",
    });
    const anchor = loadHighWater(this.#sidecar, { store: STORE, identity: this.#identity, codes: CODES });
    const stateExists = text !== null;
    let stateHash = stateExists ? sha256Hex(text) : null;
    let document = null;
    if (stateExists) {
      try {
        document = parseJsonWithoutDuplicateKeys(text);
      } catch (error) {
        throw fail("SETTLEMENT_LOG_CORRUPT_JSON", error);
      }
      if (document === null || typeof document !== "object" || Array.isArray(document) ||
          Object.keys(document).sort().join("|") !== [...DOCUMENT_KEYS].sort().join("|")) {
        throw fail("SETTLEMENT_LOG_CORRUPT");
      }
      if (document.version !== VERSION || document.store !== STORE || document.identity !== this.#identity) {
        if (document.identity !== this.#identity) throw fail("SETTLEMENT_LOG_IDENTITY_MISMATCH");
        throw fail("SETTLEMENT_LOG_CORRUPT");
      }
      if (!Array.isArray(document.entries) || !Number.isSafeInteger(document.sequence) || document.sequence < 0) {
        throw fail("SETTLEMENT_LOG_CORRUPT_SEQUENCE");
      }
    }

    const sealedBySeq = new Map();
    const sealedByTx = new Map();
    for (const segment of sealed.segments) {
      for (const entry of segment.entries) {
        if (sealedBySeq.has(entry.seq)) throw fail(SEGMENT_PREFIX + "_CORRUPT_SEQUENCE");
        sealedBySeq.set(entry.seq, entry);
        if (sealedByTx.has(entry.txId)) throw fail("FEE_DOUBLE_DEBIT");
        sealedByTx.set(entry.txId, entry);
      }
    }
    const maxSealedSeq = sealedBySeq.size === 0 ? 0 : Math.max(...sealedBySeq.keys());
    const sequence = document === null ? maxSealedSeq : document.sequence;
    if (sequence < maxSealedSeq) throw fail(SEGMENT_PREFIX + "_ROLLBACK");

    const entries = [];
    if (document !== null) {
      if (document.entries.length > this.#maxEntries) throw fail(CODES.budget);
      let previousSeq = null;
      const liveTx = new Set();
      for (const raw of document.entries) {
        validateEntry(raw, { corrupt: true });
        if (raw.seq > sequence) throw fail("SETTLEMENT_LOG_CORRUPT_SEQUENCE");
        if (previousSeq === null) {
          if (sealed.segments.length === 0 && raw.seq !== 1) throw fail("SETTLEMENT_LOG_CORRUPT_SEQUENCE");
        } else if (sealed.segments.length === 0 ? raw.seq !== previousSeq + 1 : raw.seq <= previousSeq) {
          throw fail("SETTLEMENT_LOG_CORRUPT_SEQUENCE");
        }
        if (liveTx.has(raw.txId)) throw fail("FEE_DOUBLE_DEBIT");
        liveTx.add(raw.txId);
        previousSeq = raw.seq;
        entries.push(Object.freeze({ ...raw }));
      }
    }

    let verdict;
    try {
      verdict = verifyHighWater({ anchor, sequence, stateHash, codes: CODES, allowMissingEmpty: true, stateExists });
    } catch (error) {
      if (error?.code !== CODES.hashMismatch || anchor === null || document === null) throw error;
      const merged = new Map(sealedBySeq);
      for (const entry of entries) merged.set(entry.seq, entry);
      const oldEntries = [...merged.values()].sort((a, b) => a.seq - b.seq);
      const rebuilt = JSON.stringify(this.#document(oldEntries, sequence));
      if (sha256Hex(rebuilt) !== anchor.stateHash) throw error;
      verdict = Object.freeze({ needsAnchor: true });
    }

    let removed = 0;
    const remaining = [];
    for (const entry of entries) {
      const sealedEntry = sealedByTx.get(entry.txId);
      if (!sealedEntry) {
        remaining.push(entry);
        continue;
      }
      if (JSON.stringify(sealedEntry) !== JSON.stringify(entry)) {
        throw fail(SEGMENT_PREFIX + "_CORRUPT");
      }
      removed += 1;
    }
    if (removed > 0) {
      const nextText = JSON.stringify(this.#document(remaining, sequence));
      try {
        this.#atomicWrite(this.#path, nextText, { mode: 0o600 });
        this.#atomicWriteAnchor(this.#sidecar, {
          store: STORE,
          identity: this.#identity,
          sequence,
          stateHash: sha256Hex(nextText),
        });
      } catch (error) {
        throw fail("SETTLEMENT_LOG_WRITE_FAILED", error);
      }
      stateHash = sha256Hex(nextText);
      verdict = Object.freeze({ needsAnchor: false });
      this.#entries = remaining;
    } else {
      this.#entries = entries;
    }
    if (verdict.needsAnchor) {
      try {
        this.#atomicWriteAnchor(this.#sidecar, { store: STORE, identity: this.#identity, sequence, stateHash });
      } catch (error) {
        throw fail("SETTLEMENT_LOG_SIDECAR_WRITE_FAILED", error);
      }
    }
    this.#segments = sealed.segments;
    this.#segmentChainHead = sealed.chainHead;
    this.#segmentOrdinal = sealed.ordinal;
    this.#sealedRecords = sealed.segments.reduce((sum, segment) => sum + segment.recordCount, 0);
    this.#byTxId = new Map(sealedByTx);
    for (const entry of this.#entries) this.#byTxId.set(entry.txId, entry);
    this.#sequence = sequence;
    this.#stateHash = stateHash;
    this.#stateBytes = !stateExists
      ? 0
      : removed === 0
        ? Buffer.byteLength(text, "utf8")
        : Buffer.byteLength(JSON.stringify(this.#document(this.#entries, sequence)), "utf8");
    if (this.#stateBytes > this.#maxBytes) throw fail(CODES.budget);
    this.#loaded = true;
    return this;
  }

  #assertLoaded() {
    if (!this.#loaded) throw fail("SETTLEMENT_LOG_READ_FAILED");
    if (this.#poisoned !== null) throw fail("SETTLEMENT_LOG_POISONED", this.#poisoned);
  }

  append(raw) {
    this.#assertLoaded();
    validateSettlementShape(raw);
    if (this.#byTxId.has(raw.txId)) throw fail("FEE_DOUBLE_DEBIT");
    if (this.#entries.length + 1 > this.#maxEntries) throw fail(CODES.budget);
    const entry = {
      seq: this.#sequence + 1,
      txId: raw.txId,
      holdId: raw.holdId ?? null,
      held: String(raw.held),
      admissionFee: String(raw.admissionFee),
      admissionReason: raw.admissionReason,
      executionFee: String(raw.executionFee),
      executionReason: raw.executionReason,
      charged: String(raw.charged),
      refunded: String(raw.refunded),
      reason: raw.reason,
      outcome: raw.outcome,
      height: raw.height ?? null,
      blockHash: raw.blockHash ?? null,
      at: raw.at,
    };
    validateEntry(entry);
    const entries = [...this.#entries, Object.freeze(entry)];
    const text = JSON.stringify(this.#document(entries, entry.seq));
    if (Buffer.byteLength(text, "utf8") > this.#maxBytes) throw fail(CODES.budget);
    const stateHash = sha256Hex(text);
    try {
      this.#atomicWrite(this.#path, text, { mode: 0o600 });
    } catch (error) {
      throw fail("SETTLEMENT_LOG_WRITE_FAILED", error);
    }
    try {
      this.#atomicWriteAnchor(this.#sidecar, {
        store: STORE,
        identity: this.#identity,
        sequence: entry.seq,
        stateHash,
      });
    } catch (error) {
      this.#poisoned = error;
      throw fail("SETTLEMENT_LOG_SIDECAR_WRITE_FAILED", error);
    }
    this.#entries = entries;
    this.#byTxId.set(entry.txId, entries[entries.length - 1]);
    this.#sequence = entry.seq;
    this.#stateHash = stateHash;
    this.#stateBytes = Buffer.byteLength(text, "utf8");
    return { ...entry };
  }

  // Replace an existing terminal record with a corrected one (e.g. when a
  // synced canonical chain shows a transaction committed that this node had
  // recorded as expired/cancelled). Keeps the append-only sequence monotonic.
  replace(txId, raw) {
    this.#assertLoaded();
    validateSettlementShape(raw);
    if (typeof txId !== "string" || txId.length === 0) throw fail("SETTLEMENT_LOG_CORRUPT");
    if (raw.txId !== txId) throw fail("SETTLEMENT_LOG_CORRUPT");
    if (!this.#byTxId.has(txId)) return this.append(raw);
    const filtered = this.#entries.filter((entry) => entry.txId !== txId);
    if (filtered.length + 1 > this.#maxEntries) throw fail(CODES.budget);
    const newSeq = this.#sequence + 1;
    const entry = {
      seq: newSeq,
      txId: raw.txId,
      holdId: raw.holdId ?? null,
      held: String(raw.held),
      admissionFee: String(raw.admissionFee),
      admissionReason: raw.admissionReason,
      executionFee: String(raw.executionFee),
      executionReason: raw.executionReason,
      charged: String(raw.charged),
      refunded: String(raw.refunded),
      reason: raw.reason,
      outcome: raw.outcome,
      height: raw.height ?? null,
      blockHash: raw.blockHash ?? null,
      at: raw.at,
    };
    validateEntry(entry);
    const entries = [...filtered, Object.freeze(entry)];
    const text = JSON.stringify(this.#document(entries, newSeq));
    if (Buffer.byteLength(text, "utf8") > this.#maxBytes) throw fail(CODES.budget);
    const stateHash = sha256Hex(text);
    try {
      this.#atomicWrite(this.#path, text, { mode: 0o600 });
    } catch (error) {
      throw fail("SETTLEMENT_LOG_WRITE_FAILED", error);
    }
    try {
      this.#atomicWriteAnchor(this.#sidecar, {
        store: STORE,
        identity: this.#identity,
        sequence: newSeq,
        stateHash,
      });
    } catch (error) {
      this.#poisoned = error;
      throw fail("SETTLEMENT_LOG_SIDECAR_WRITE_FAILED", error);
    }
    this.#entries = entries;
    this.#byTxId.delete(txId);
    this.#byTxId.set(txId, entries[entries.length - 1]);
    this.#sequence = newSeq;
    this.#stateHash = stateHash;
    this.#stateBytes = Buffer.byteLength(text, "utf8");
    return { ...entry };
  }

  *historyStream(txId, { limit = 10_000 } = {}) {
    if (typeof txId !== "string" || txId.length === 0) return;
    if (!Number.isSafeInteger(limit) || limit < 1) throw fail("SETTLEMENT_LOG_HISTORY_LIMIT");
    const found = [];
    for (const segment of this.#segments) {
      for (const entry of segment.entries) if (entry.txId === txId) found.push(entry);
    }
    for (const entry of this.#entries) if (entry.txId === txId) found.push(entry);
    found.sort((a, b) => a.seq - b.seq);
    let count = 0;
    for (const entry of found) {
      if (count >= limit) return;
      count += 1;
      yield { ...entry };
    }
  }

  history(txId, options = {}) {
    return [...this.historyStream(txId, options)];
  }

  compact({
    retentionDepth = 0,
    maxSegmentEntries = DURABLE_STORE_LIMITS.sealedSegmentMaxEntries.fallback,
    onPhase = null,
  } = {}) {
    this.#assertLoaded();
    if (!Number.isSafeInteger(retentionDepth) || retentionDepth < 0) {
      throw fail("SETTLEMENT_LOG_COMPACT_CONFIG");
    }
    if (!Number.isSafeInteger(maxSegmentEntries) || maxSegmentEntries < 1) {
      throw fail("SETTLEMENT_LOG_COMPACT_CONFIG");
    }
    const cutoff = this.#sequence - retentionDepth;
    if (retentionDepth === 0 || cutoff < 1) {
      return { sealedSegments: 0, sealedEntries: 0, remainingEntries: this.#entries.length };
    }
    const eligible = this.#entries
      .filter((entry) => COMPACTABLE_OUTCOMES.has(entry.outcome) && entry.seq <= cutoff)
      .sort((a, b) => a.seq - b.seq);
    if (eligible.length === 0) {
      return { sealedSegments: 0, sealedEntries: 0, remainingEntries: this.#entries.length };
    }
    const chunks = [];
    for (let i = 0; i < eligible.length; i += maxSegmentEntries) {
      chunks.push(eligible.slice(i, i + maxSegmentEntries));
    }
    if (typeof onPhase === "function") onPhase("before-seal");
    let previousHead = this.#segmentChainHead;
    let ordinal = this.#segmentOrdinal;
    const newSegments = [];
    let totalRecords = this.#sealedRecords;
    for (const chunk of chunks) {
      ordinal += 1;
      const manifest = buildSealedManifest({
        store: STORE,
        identity: this.#identity,
        ordinal,
        entries: chunk,
        previousChainHead: previousHead,
        prefix: SEGMENT_PREFIX,
      });
      writeSealedManifest(this.#path, STORE, this.#identity, manifest, {
        prefix: SEGMENT_PREFIX,
        atomicWrite: this.#atomicWrite,
        atomicWriteAnchor: this.#atomicWriteAnchor,
        compress: this.#compressSegments,
      });
      previousHead = manifest.chainHead;
      totalRecords += manifest.recordCount;
      newSegments.push(manifest);
    }
    try {
      updateSegmentHead(this.#path, STORE, this.#identity, newSegments[newSegments.length - 1], totalRecords);
    } catch (error) {
      throw fail(CODES.segmentWriteFailed, error);
    }
    try {
      loadSealedSegments(this.#path, {
        store: STORE,
        identity: this.#identity,
        prefix: SEGMENT_PREFIX,
        validateEntry(raw) {
          validateEntry(raw, { corrupt: true });
        },
      });
    } catch (error) {
      throw fail(CODES.segmentWriteFailed, error);
    }
    if (typeof onPhase === "function") onPhase("after-seal");
    const sealedTx = new Set(eligible.map((entry) => entry.txId));
    const remaining = this.#entries.filter((entry) => !sealedTx.has(entry.txId));
    const text = JSON.stringify(this.#document(remaining, this.#sequence));
    try {
      this.#atomicWrite(this.#path, text, { mode: 0o600 });
    } catch (error) {
      throw fail("SETTLEMENT_LOG_WRITE_FAILED", error);
    }
    if (typeof onPhase === "function") onPhase("after-live-write");
    const stateHash = sha256Hex(text);
    try {
      this.#atomicWriteAnchor(this.#sidecar, {
        store: STORE,
        identity: this.#identity,
        sequence: this.#sequence,
        stateHash,
      });
    } catch (error) {
      this.#poisoned = error;
      throw fail("SETTLEMENT_LOG_SIDECAR_WRITE_FAILED", error);
    }
    if (typeof onPhase === "function") onPhase("after-sidecar-write");
    this.#segments = [...this.#segments, ...newSegments.map((segment) => Object.freeze({ ...segment }))];
    this.#segmentChainHead = previousHead;
    this.#segmentOrdinal = ordinal;
    this.#sealedRecords = totalRecords;
    this.#entries = remaining.map((entry) => Object.freeze({ ...entry }));
    for (const segment of newSegments) {
      for (const entry of segment.entries) this.#byTxId.set(entry.txId, entry);
    }
    this.#stateHash = stateHash;
    this.#stateBytes = Buffer.byteLength(text, "utf8");
    return {
      sealedSegments: newSegments.length,
      sealedEntries: eligible.length,
      remainingEntries: remaining.length,
    };
  }
}

export { CODES as SETTLEMENT_LOG_CODES, STORE as TX_SETTLEMENT_LOG_STORE };
