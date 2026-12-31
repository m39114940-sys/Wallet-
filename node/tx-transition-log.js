// Durable transaction transition log (Piece 17, Piece 19 lifecycle).
// The live snapshot is replaced with the Piece 16 atomic store helper and
// protected by an identity-bound high-water sidecar. Terminal transaction
// histories older than the configured retention depth can be compacted into
// sealed, hash-chained audit segments without dropping any record.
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
  SEALED_MAX_FILE_BYTES,
  buildSealedManifest,
  loadSealedSegments,
  storeUsage,
  updateSegmentHead,
  writeSealedManifest,
} from "./durable-store-lifecycle.js";
import { parseJsonWithoutDuplicateKeys } from "./strict-json.js";
import { TX_STATES, TERMINAL_STATES, assertTransitionAllowed } from "./tx-lifecycle.js";

const STORE = "tx-transition-log";
const VERSION = 1;
const MAX_BYTES = DURABLE_STORE_LIMITS.maxTxTransitionBytes.fallback;
const MAX_ENTRIES = DURABLE_STORE_LIMITS.maxTxTransitionEntries.fallback;
const HASH_64 = /^[0-9a-f]{64}$/;
const STATE_SET = new Set(TX_STATES);
const STATE_KEYS = ["from", "to", "txId", "reasonCode", "height", "blockHash", "at"];
const DOCUMENT_KEYS = ["version", "store", "identity", "sequence", "entries"];
const SEGMENT_PREFIX = "TX_LOG_SEGMENT";

const CODES = Object.freeze({
  highwaterMissing: "TX_LOG_SIDECAR_MISSING",
  highwaterCorrupt: "TX_LOG_SIDECAR_CORRUPT",
  highwaterTooLarge: "TX_LOG_SIDECAR_TOO_LARGE",
  identityMismatch: "TX_LOG_IDENTITY_MISMATCH",
  rollback: "TX_LOG_ROLLBACK",
  hashMismatch: "TX_LOG_HASH_MISMATCH",
  stateMissing: "TX_LOG_STATE_MISSING",
  budget: "TX_LOG_BUDGET_EXCEEDED",
  segmentWriteFailed: "TX_LOG_SEGMENT_WRITE_FAILED",
});

function fail(code, cause = undefined) {
  const error = new Error(code);
  error.code = code;
  if (cause !== undefined) error.cause = cause;
  return error;
}

function validateTransition(entry, previousState, { corrupt = false } = {}) {
  const bad = (code) => {
    if (corrupt) throw fail("TX_LOG_CORRUPT", null);
    throw fail(code);
  };
  if (entry === null || typeof entry !== "object" || Array.isArray(entry) ||
      Object.keys(entry).sort().join("|") !== [...STATE_KEYS, "seq"].sort().join("|")) {
    bad("TX_LOG_CORRUPT");
  }
  if (!Number.isSafeInteger(entry.seq) || entry.seq < 1) bad("TX_LOG_CORRUPT_SEQUENCE");
  if (typeof entry.txId !== "string" || !HASH_64.test(entry.txId)) bad("TX_LOG_CORRUPT");
  if (!STATE_SET.has(entry.to)) bad("TX_LOG_CORRUPT");
  if (entry.from !== null && !STATE_SET.has(entry.from)) bad("TX_LOG_CORRUPT");
  if (entry.from !== previousState) bad("TX_LOG_CORRUPT_SEQUENCE");
  if (entry.reasonCode !== null && (typeof entry.reasonCode !== "string" || entry.reasonCode.length === 0 || entry.reasonCode.length > 128)) {
    bad("TX_LOG_CORRUPT");
  }
  if (entry.height !== null && (!Number.isSafeInteger(entry.height) || entry.height < 0)) bad("TX_LOG_CORRUPT");
  if (entry.blockHash !== null && (typeof entry.blockHash !== "string" || !HASH_64.test(entry.blockHash))) bad("TX_LOG_CORRUPT");
  if (!Number.isSafeInteger(entry.at) || entry.at < 0) bad("TX_LOG_CORRUPT");
  const forced = entry.reasonCode === "TX_COMMITTED_AFTER_LOCAL_EXPIRY" &&
    entry.from !== null && TERMINAL_STATES.has(entry.from) && entry.to === "Committed";
  try {
    assertTransitionAllowed(entry.from, entry.to, { force: forced });
  } catch (error) {
    if (corrupt) throw fail("TX_LOG_CORRUPT", error);
    throw fail(error.code, error);
  }
}

export class TxTransitionLog {
  #path;
  #sidecar;
  #identity;
  #maxEntries;
  #maxBytes;
  #atomicWrite;
  #atomicWriteAnchor;
  #compressSegments;
  #entries = [];
  #txStates = new Map();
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
    if (typeof identity !== "string" || identity.length === 0) throw fail("TX_LOG_IDENTITY_MISMATCH");
    if (typeof compressSegments !== "boolean") throw fail("TX_LOG_COMPACT_CONFIG");
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) throw fail(CODES.budget);
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw fail(CODES.budget);
    if (typeof atomicWrite !== "function" || typeof atomicWriteAnchor !== "function") {
      throw fail("TX_LOG_WRITE_FAILED");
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

  get entries() {
    return this.#entries.map((entry) => ({ ...entry }));
  }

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

  #document(entries, sequence) {
    return { version: VERSION, store: STORE, identity: this.#identity, sequence, entries };
  }

  #rebuildTxStates(entries) {
    const states = new Map();
    for (const entry of entries) states.set(entry.txId, entry.to);
    return states;
  }

  load() {
    const sealed = loadSealedSegments(this.#path, {
      store: STORE,
      identity: this.#identity,
      prefix: SEGMENT_PREFIX,
      validateEntry(raw, { txStates }) {
        const previous = txStates.get(raw.txId) ?? null;
        validateTransition(raw, previous, { corrupt: true });
        txStates.set(raw.txId, raw.to);
      },
    });
    const text = readRegularFileText(this.#path, {
      maxBytes: this.#maxBytes,
      tooLargeCode: CODES.budget,
      unsafeCode: "TX_LOG_UNSAFE_FILE",
      readCode: "TX_LOG_READ_FAILED",
    });
    const anchor = loadHighWater(this.#sidecar, {
      store: STORE,
      identity: this.#identity,
      codes: CODES,
    });
    const stateExists = text !== null;
    let stateHash = stateExists ? sha256Hex(text) : null;
    const document = stateExists ? (() => {
      let parsed;
      try {
        parsed = parseJsonWithoutDuplicateKeys(text);
      } catch (error) {
        throw fail("TX_LOG_CORRUPT_JSON", error);
      }
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed) ||
          Object.keys(parsed).sort().join("|") !== [...DOCUMENT_KEYS].sort().join("|")) {
        throw fail("TX_LOG_CORRUPT");
      }
      if (parsed.version !== VERSION || parsed.store !== STORE || parsed.identity !== this.#identity) {
        if (parsed.identity !== this.#identity) throw fail("TX_LOG_IDENTITY_MISMATCH");
        throw fail("TX_LOG_CORRUPT");
      }
      if (!Array.isArray(parsed.entries) || !Number.isSafeInteger(parsed.sequence) || parsed.sequence < 0) {
        throw fail("TX_LOG_CORRUPT_SEQUENCE");
      }
      return parsed;
    })() : null;

    const sealedBySeq = new Map();
    const sealedByTx = new Map();
    for (const segment of sealed.segments) {
      for (const entry of segment.entries) {
        if (sealedBySeq.has(entry.seq)) throw fail(SEGMENT_PREFIX + "_CORRUPT_SEQUENCE");
        sealedBySeq.set(entry.seq, entry);
        if (!sealedByTx.has(entry.txId)) sealedByTx.set(entry.txId, new Map());
        sealedByTx.get(entry.txId).set(entry.seq, entry);
      }
    }
    const maxSealedSeq = sealedBySeq.size === 0 ? 0 : Math.max(...sealedBySeq.keys());
    const sequence = document === null ? maxSealedSeq : document.sequence;
    if (sequence < maxSealedSeq) throw fail(SEGMENT_PREFIX + "_ROLLBACK");

    const entries = [];
    if (document !== null) {
      if (document.entries.length > this.#maxEntries) throw fail(CODES.budget);
      let previousSeq = null;
      const txStates = new Map();
      for (const raw of document.entries) {
        if (raw === null || typeof raw !== "object") throw fail("TX_LOG_CORRUPT");
        if (!Number.isSafeInteger(raw.seq) || raw.seq < 1 || raw.seq > sequence) {
          throw fail("TX_LOG_CORRUPT_SEQUENCE");
        }
        if (previousSeq === null) {
          if (sealed.segments.length === 0 && raw.seq !== 1) throw fail("TX_LOG_CORRUPT_SEQUENCE");
        } else if (sealed.segments.length === 0 ? raw.seq !== previousSeq + 1 : raw.seq <= previousSeq) {
          throw fail("TX_LOG_CORRUPT_SEQUENCE");
        }
        const previous = txStates.get(raw.txId) ?? null;
        validateTransition(raw, previous, { corrupt: true });
        if (previous === null && raw.from !== null) throw fail("TX_LOG_CORRUPT_SEQUENCE");
        txStates.set(raw.txId, raw.to);
        previousSeq = raw.seq;
        entries.push(Object.freeze({ ...raw }));
      }
    }

    let verdict;
    try {
      verdict = verifyHighWater({
        anchor,
        sequence,
        stateHash,
        codes: CODES,
        allowMissingEmpty: true,
        stateExists,
      });
    } catch (error) {
      if (error?.code !== CODES.hashMismatch || anchor === null || document === null) throw error;
      // Crash after the live rewrite and before the live sidecar rewrite:
      // rebuild the old live document by merging sealed records back in.
      const merged = new Map(sealedBySeq);
      for (const entry of entries) merged.set(entry.seq, entry);
      const oldEntries = [...merged.values()].sort((a, b) => a.seq - b.seq);
      const rebuilt = JSON.stringify(this.#document(oldEntries, sequence));
      if (sha256Hex(rebuilt) !== anchor.stateHash) throw error;
      verdict = Object.freeze({ needsAnchor: true });
    }

    // Crash after seal and before live rewrite: remove records already copied
    // to a validated sealed segment, and verify the overlapping bytes match.
    let removed = 0;
    const remaining = [];
    for (const entry of entries) {
      const sealedForTx = sealedByTx.get(entry.txId);
      if (!sealedForTx) {
        remaining.push(entry);
        continue;
      }
      const sealedEntry = sealedForTx.get(entry.seq);
      if (!sealedEntry || JSON.stringify(sealedEntry) !== JSON.stringify(entry)) {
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
        throw fail("TX_LOG_WRITE_FAILED", error);
      }
      stateHash = sha256Hex(nextText);
      verdict = Object.freeze({ needsAnchor: false });
      this.#entries = remaining;
    } else {
      this.#entries = entries;
    }
    if (verdict.needsAnchor) {
      try {
        this.#atomicWriteAnchor(this.#sidecar, {
          store: STORE,
          identity: this.#identity,
          sequence,
          stateHash,
        });
      } catch (error) {
        throw fail("TX_LOG_SIDECAR_WRITE_FAILED", error);
      }
    }
    this.#segments = sealed.segments;
    this.#segmentChainHead = sealed.chainHead;
    this.#segmentOrdinal = sealed.ordinal;
    this.#sealedRecords = sealed.segments.reduce((sum, segment) => sum + segment.recordCount, 0);
    this.#txStates = this.#rebuildTxStates(this.#entries);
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
    if (!this.#loaded) throw fail("TX_LOG_READ_FAILED");
    if (this.#poisoned !== null) throw fail("TX_LOG_POISONED", this.#poisoned);
  }

  #prepare(newEntries) {
    const prepared = [];
    const states = new Map(this.#txStates);
    let seq = this.#sequence;
    for (const raw of newEntries) {
      const entry = {
        seq: ++seq,
        txId: raw.txId,
        from: raw.from,
        to: raw.to,
        reasonCode: raw.reasonCode ?? null,
        height: raw.height ?? null,
        blockHash: raw.blockHash ?? null,
        at: raw.at,
      };
      const previous = states.get(entry.txId) ?? null;
      if (entry.from !== previous) throw fail("TX_TRANSITION_ILLEGAL");
      validateTransition(entry, previous);
      states.set(entry.txId, entry.to);
      prepared.push(entry);
    }
    return { prepared, states };
  }

  appendMany(newEntries) {
    this.#assertLoaded();
    if (!Array.isArray(newEntries) || newEntries.length === 0) return 0;
    const { prepared, states } = this.#prepare(newEntries);
    const entries = [...this.#entries, ...prepared];
    if (entries.length > this.#maxEntries) throw fail(CODES.budget);
    const text = JSON.stringify(this.#document(entries, this.#sequence + prepared.length));
    if (Buffer.byteLength(text, "utf8") > this.#maxBytes) throw fail(CODES.budget);
    const stateHash = sha256Hex(text);
    try {
      this.#atomicWrite(this.#path, text, { mode: 0o600 });
    } catch (error) {
      throw fail("TX_LOG_WRITE_FAILED", error);
    }
    try {
      this.#atomicWriteAnchor(this.#sidecar, {
        store: STORE,
        identity: this.#identity,
        sequence: this.#sequence + prepared.length,
        stateHash,
      });
    } catch (error) {
      this.#poisoned = error;
      throw fail("TX_LOG_SIDECAR_WRITE_FAILED", error);
    }
    this.#entries = entries.map((entry) => Object.freeze({ ...entry }));
    this.#txStates = states;
    this.#sequence += prepared.length;
    this.#stateHash = stateHash;
    this.#stateBytes = Buffer.byteLength(text, "utf8");
    return prepared.length;
  }

  append(entry) {
    this.appendMany([entry]);
    return this.#sequence;
  }

  // Full terminal transition history of sealed transactions, used to seed the
  // lifecycle so a compacted transaction can never re-enter or be rewritten.
  sealedTerminalEntries() {
    const latest = new Map();
    for (const segment of this.#segments) {
      for (const entry of segment.entries) {
        const current = latest.get(entry.txId);
        if (!current || entry.seq > current.seq) latest.set(entry.txId, entry);
      }
    }
    return [...latest.values()]
      .filter((entry) => TERMINAL_STATES.has(entry.to))
      .sort((a, b) => a.seq - b.seq)
      .map((entry) => ({ ...entry }));
  }

  *historyStream(txId, { limit = 10_000 } = {}) {
    if (typeof txId !== "string" || txId.length === 0) return;
    if (!Number.isSafeInteger(limit) || limit < 1) throw fail("TX_LOG_HISTORY_LIMIT");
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

  // Seal eligible terminal transaction histories and then remove them from the
  // live log. Every sealed record stays readable from history() and audit segments.
  compact({
    retentionDepth = 0,
    maxSegmentEntries = DURABLE_STORE_LIMITS.sealedSegmentMaxEntries.fallback,
    onPhase = null,
  } = {}) {
    this.#assertLoaded();
    if (!Number.isSafeInteger(retentionDepth) || retentionDepth < 0) {
      throw fail("TX_LOG_COMPACT_CONFIG");
    }
    if (!Number.isSafeInteger(maxSegmentEntries) || maxSegmentEntries < 1) {
      throw fail("TX_LOG_COMPACT_CONFIG");
    }
    const cutoff = this.#sequence - retentionDepth;
    if (retentionDepth === 0 || cutoff < 1) {
      return { sealedSegments: 0, sealedEntries: 0, remainingEntries: this.#entries.length };
    }
    const byTx = new Map();
    for (const entry of this.#entries) {
      if (!byTx.has(entry.txId)) byTx.set(entry.txId, []);
      byTx.get(entry.txId).push(entry);
    }
    const eligible = [];
    for (const list of byTx.values()) {
      const last = list[list.length - 1];
      if (!TERMINAL_STATES.has(last.to)) continue;
      if (last.seq > cutoff) continue;
      eligible.push(...list);
    }
    if (eligible.length === 0) {
      return { sealedSegments: 0, sealedEntries: 0, remainingEntries: this.#entries.length };
    }
    eligible.sort((a, b) => a.seq - b.seq);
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
    // Verify the sealed record count and running hash chain on disk before
    // removing anything from the live log.
    try {
      loadSealedSegments(this.#path, {
        store: STORE,
        identity: this.#identity,
        prefix: SEGMENT_PREFIX,
        validateEntry(raw, { txStates }) {
          const previous = txStates.get(raw.txId) ?? null;
          validateTransition(raw, previous, { corrupt: true });
          txStates.set(raw.txId, raw.to);
        },
      });
    } catch (error) {
      throw fail(CODES.segmentWriteFailed, error);
    }
    if (typeof onPhase === "function") onPhase("after-seal");
    const sealedSeq = new Set(eligible.map((entry) => entry.seq));
    const remaining = this.#entries.filter((entry) => !sealedSeq.has(entry.seq));
    const text = JSON.stringify(this.#document(remaining, this.#sequence));
    try {
      this.#atomicWrite(this.#path, text, { mode: 0o600 });
    } catch (error) {
      throw fail("TX_LOG_WRITE_FAILED", error);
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
      throw fail("TX_LOG_SIDECAR_WRITE_FAILED", error);
    }
    if (typeof onPhase === "function") onPhase("after-sidecar-write");
    this.#segments = [...this.#segments, ...newSegments.map((segment) => Object.freeze({ ...segment }))];
    this.#segmentChainHead = previousHead;
    this.#segmentOrdinal = ordinal;
    this.#sealedRecords = totalRecords;
    this.#entries = remaining.map((entry) => Object.freeze({ ...entry }));
    this.#txStates = this.#rebuildTxStates(this.#entries);
    this.#stateHash = stateHash;
    this.#stateBytes = Buffer.byteLength(text, "utf8");
    return {
      sealedSegments: newSegments.length,
      sealedEntries: eligible.length,
      remainingEntries: remaining.length,
    };
  }
}

export { CODES as TX_LOG_CODES, STORE as TX_TRANSITION_LOG_STORE, SEALED_MAX_FILE_BYTES };
