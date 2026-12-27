// Shared durable-store budgets and sealed audit-segment helpers (Piece 19).
//
// Sealed segments are plain JSON files written with the Piece 16 atomic helper
// and guarded by an identity-bound high-water sidecar. The high-water sequence
// is the segment ordinal, which is monotonic for one store identity.
import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  atomicWriteFile,
  atomicWriteHighWater,
  highWaterPath,
  loadHighWater,
  readRegularFileText,
  sha256Hex,
  verifyHighWater,
} from "./atomic-store-file.js";
import { parseJsonWithoutDuplicateKeys } from "./strict-json.js";

const KIB = 1024;
const MIB = 1024 * 1024;

export const DURABLE_STORE_LIMITS = Object.freeze({
  maxTxTransitionEntries: Object.freeze({ fallback: 1_000_000, hard: 10_000_000 }),
  maxTxTransitionBytes: Object.freeze({ fallback: 16 * MIB, hard: 256 * MIB }),
  maxTxSettlementEntries: Object.freeze({ fallback: 1_000_000, hard: 10_000_000 }),
  maxTxSettlementBytes: Object.freeze({ fallback: 16 * MIB, hard: 256 * MIB }),
  maxMempoolEntries: Object.freeze({ fallback: 5000, hard: 100_000 }),
  maxWitnessEntries: Object.freeze({ fallback: 1_000_000, hard: 10_000_000 }),
  maxWitnessBytes: Object.freeze({ fallback: 1 * MIB, hard: 64 * MIB }),
  maxAdmissionLedgerEntries: Object.freeze({ fallback: 1_000_000, hard: 10_000_000 }),
  maxAdmissionLedgerBytes: Object.freeze({ fallback: 64 * MIB, hard: 256 * MIB }),
  maxMiningLeaseEntries: Object.freeze({ fallback: 1_000_000, hard: 10_000_000 }),
  maxMiningLeaseBytes: Object.freeze({ fallback: 64 * MIB, hard: 256 * MIB }),
  maxEvidenceEntries: Object.freeze({ fallback: 1_000_000, hard: 10_000_000 }),
  maxEvidenceBytes: Object.freeze({ fallback: 16 * MIB, hard: 256 * MIB }),
  auditRetentionDepth: Object.freeze({ fallback: 0, hard: 100_000_000 }),
  sealedSegmentMaxEntries: Object.freeze({ fallback: 1000, hard: 100_000 }),
});

// Validate every configured durable-store budget before genesis or storage work.
export function normalizeDurableStoreOptions(options = {}) {
  const normalized = {};
  for (const [name, limit] of Object.entries(DURABLE_STORE_LIMITS)) {
    const value = options[name] ?? limit.fallback;
    if (!Number.isSafeInteger(value) || value < (name === "auditRetentionDepth" ? 0 : 1) || value > limit.hard) {
      const error = new TypeError(`${name} must be a safe integer within its supported limit`);
      error.code = "DURABLE_STORE_CONFIG_INVALID";
      throw error;
    }
    normalized[name] = value;
  }
  return Object.freeze(normalized);
}

export function storeUsage(entries, bytes, maxEntries, maxBytes) {
  return Object.freeze({
    entries,
    bytes,
    maxEntries,
    maxBytes,
  });
}

export const SEALED_MAX_FILE_BYTES = 64 * MIB;
const MANIFEST_KEYS = [
  "version", "store", "identity", "segmentId", "ordinal", "recordCount",
  "firstSeq", "lastSeq", "firstHeight", "lastHeight", "previousHead",
  "chainHead", "entries",
];
const COMPRESSED_MANIFEST_KEYS = [...MANIFEST_KEYS, "entryEncoding", "entriesHash"];
const ENTRY_ENCODING = "gzip-base64";
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const HEAD_KEYS = ["version", "store", "identity", "ordinal", "chainHead", "recordCount"];

function segmentStore(store) {
  return store + "-segment-head";
}

function segmentCodes(codes, prefix) {
  return Object.freeze({
    highwaterMissing: prefix + "_SIDECAR_MISSING",
    highwaterCorrupt: prefix + "_SIDECAR_CORRUPT",
    highwaterTooLarge: prefix + "_SIDECAR_TOO_LARGE",
    identityMismatch: prefix + "_IDENTITY_MISMATCH",
    rollback: prefix + "_ROLLBACK",
    hashMismatch: prefix + "_HASH_MISMATCH",
    stateMissing: prefix + "_STATE_MISSING",
  });
}

// Decode the deterministic gzip entries payload and verify its full round-trip
// hash. Any decode or hash failure refuses the segment.
function decodeCompressedEntries(manifest, prefix) {
  if (manifest.entryEncoding !== ENTRY_ENCODING) throw coded(prefix + "_CORRUPT");
  if (typeof manifest.entries !== "string" || !BASE64.test(manifest.entries) ||
      manifest.entries.length % 4 !== 0 || typeof manifest.entriesHash !== "string" ||
      !/^[0-9a-f]{64}$/.test(manifest.entriesHash)) {
    throw coded(prefix + "_CORRUPT");
  }
  let gz;
  try {
    gz = Buffer.from(manifest.entries, "base64");
  } catch (error) {
    throw coded(prefix + "_CORRUPT", error);
  }
  if (gz.toString("base64") !== manifest.entries) throw coded(prefix + "_CORRUPT");
  let decoded;
  try {
    decoded = gunzipSync(gz, { maxOutputLength: SEALED_MAX_FILE_BYTES });
  } catch (error) {
    if (error?.code === "ERR_BUFFER_TOO_LARGE") throw coded(prefix + "_TOO_LARGE", error);
    throw coded(prefix + "_CORRUPT", error);
  }
  let entriesText;
  try {
    entriesText = new TextDecoder("utf-8", { fatal: true }).decode(decoded);
  } catch (error) {
    throw coded(prefix + "_CORRUPT", error);
  }
  if (sha256Hex(entriesText) !== manifest.entriesHash) throw coded(prefix + "_HASH_MISMATCH");
  try {
    return parseJsonWithoutDuplicateKeys(entriesText);
  } catch (error) {
    throw coded(prefix + "_CORRUPT_JSON", error);
  }
}

function encodeSealedManifest(manifest, { compress }) {
  if (!compress) return JSON.stringify(manifest);
  const entriesText = JSON.stringify(manifest.entries);
  const entriesHash = sha256Hex(entriesText);
  const gz = gzipSync(Buffer.from(entriesText, "utf8"), { level: 9 });
  const text = JSON.stringify({
    ...manifest,
    entryEncoding: ENTRY_ENCODING,
    entries: gz.toString("base64"),
    entriesHash,
  });
  const parsed = parseJsonWithoutDuplicateKeys(text);
  if (JSON.stringify(decodeCompressedEntries(parsed, "SEALED")) !== entriesText) {
    throw coded("SEALED_COMPRESSION_ROUND_TRIP_FAILED");
  }
  return text;
}

function coded(code, cause = undefined) {
  const error = new Error(code);
  error.code = code;
  if (cause !== undefined) error.cause = cause;
  return error;
}

export function segmentDirectory(path) {
  return path + ".segments";
}

export function segmentFileName(ordinal) {
  return "seg-" + String(ordinal).padStart(8, "0") + ".json";
}

export function segmentGenesisHead(store, identity) {
  return sha256Hex(`${store}\n${identity}\n`);
}

export function nextChainHead(previousChainHead, entry, store, identity) {
  return sha256Hex(`${previousChainHead ?? segmentGenesisHead(store, identity)}\n${JSON.stringify(entry)}`);
}

export function computeSegmentId({ store, identity, ordinal, recordCount, firstSeq, lastSeq, previousHead, chainHead }) {
  return sha256Hex(JSON.stringify([
    store, identity, ordinal, recordCount, firstSeq, lastSeq, previousHead, chainHead,
  ]));
}

function heightRange(entries) {
  let firstHeight = null;
  let lastHeight = null;
  for (const entry of entries) {
    if (Number.isSafeInteger(entry.height)) {
      if (firstHeight === null) firstHeight = entry.height;
      lastHeight = entry.height;
    }
  }
  return { firstHeight, lastHeight };
}

// Read every sealed segment for one store. Temp files are removed; any corrupt,
// truncated, foreign, rolled-back, or out-of-chain segment refuses startup.
export function loadSealedSegments(path, {
  store, identity, prefix, validateEntry, validateState,
}) {
  const dir = segmentDirectory(path);
  let stat;
  try {
    stat = lstatSync(dir);
  } catch (error) {
    if (error?.code === "ENOENT") return { segments: [], head: null, chainHead: null, ordinal: 0 };
    throw coded(prefix + "_UNSAFE_FILE", error);
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw coded(prefix + "_UNSAFE_FILE");

  let names;
  try {
    names = readdirSync(dir);
  } catch (error) {
    throw coded(prefix + "_READ_FAILED", error);
  }
  const segmentNames = [];
  for (const name of names) {
    if (name.startsWith(".tmp-")) {
      try { unlinkSync(join(dir, name)); } catch { /* best effort temp cleanup */ }
      continue;
    }
    const match = /^seg-([0-9]{8})\.json$/.exec(name);
    if (match) segmentNames.push({ name, ordinal: Number(match[1]) });
  }
  segmentNames.sort((a, b) => a.ordinal - b.ordinal);

  const codes = segmentCodes(null, prefix);
  const segments = [];
  let previousHead = null;
  let expectedOrdinal = 1;
  const txStates = new Map();
  for (const { name, ordinal } of segmentNames) {
    if (ordinal !== expectedOrdinal) throw coded(prefix + "_CORRUPT_SEQUENCE");
    expectedOrdinal += 1;
    const file = join(dir, name);
    let text;
    try {
      text = readRegularFileText(file, {
        maxBytes: SEALED_MAX_FILE_BYTES,
        tooLargeCode: prefix + "_TOO_LARGE",
        unsafeCode: prefix + "_UNSAFE_FILE",
        readCode: prefix + "_READ_FAILED",
      });
    } catch (error) {
      throw error;
    }
    if (text === null) throw coded(prefix + "_CORRUPT");
    const anchor = loadHighWater(highWaterPath(file), {
      store,
      identity,
      codes,
    });
    let manifest;
    try {
      manifest = parseJsonWithoutDuplicateKeys(text);
    } catch (error) {
      throw coded(prefix + "_CORRUPT_JSON", error);
    }
    const keys = manifest !== null && typeof manifest === "object" && !Array.isArray(manifest)
      ? Object.keys(manifest).sort().join("|") : null;
    const plainManifest = keys !== null && keys === [...MANIFEST_KEYS].sort().join("|");
    const compressedManifest = keys !== null && keys === [...COMPRESSED_MANIFEST_KEYS].sort().join("|");
    if (!plainManifest && !compressedManifest) throw coded(prefix + "_CORRUPT");
    if (manifest.version !== 1 || manifest.store !== store) throw coded(prefix + "_CORRUPT");
    if (manifest.identity !== identity) throw coded(prefix + "_IDENTITY_MISMATCH");
    if (manifest.ordinal !== ordinal) throw coded(prefix + "_CORRUPT_SEQUENCE");
    const entries = compressedManifest ? decodeCompressedEntries(manifest, prefix) : manifest.entries;
    if (!Array.isArray(entries) || manifest.recordCount !== entries.length) {
      throw coded(prefix + "_CORRUPT_SEQUENCE");
    }
    if (!Number.isSafeInteger(manifest.firstSeq) || !Number.isSafeInteger(manifest.lastSeq) ||
        manifest.firstSeq < 1 || manifest.lastSeq < manifest.firstSeq) {
      throw coded(prefix + "_CORRUPT");
    }
    try {
      verifyHighWater({
        anchor,
        sequence: ordinal,
        stateHash: sha256Hex(text),
        codes,
        stateExists: true,
        allowMissingEmpty: false,
      });
    } catch (error) {
      if (error?.code === codes.hashMismatch) throw coded(prefix + "_HASH_MISMATCH", error);
      if (error?.code === codes.rollback) throw coded(prefix + "_ROLLBACK", error);
      if (error?.code === codes.identityMismatch) throw coded(prefix + "_IDENTITY_MISMATCH", error);
      throw coded(prefix + "_CORRUPT", error);
    }
    if (manifest.previousHead !== previousHead) throw coded(prefix + "_CORRUPT_CHAIN");
    let chainHead = previousHead;
    let previousSeq = null;
    try {
      validateState?.(manifest);
      for (const raw of entries) {
        validateEntry(raw, { corrupt: true, txStates });
        if (previousSeq !== null && raw.seq <= previousSeq) throw coded(prefix + "_CORRUPT_SEQUENCE");
        previousSeq = raw.seq;
        chainHead = nextChainHead(chainHead, raw, store, identity);
      }
    } catch (error) {
      if (typeof error?.code === "string" && error.code.startsWith(prefix + "_")) throw error;
      throw coded(prefix + "_CORRUPT", error);
    }
    if (chainHead !== manifest.chainHead) throw coded(prefix + "_HASH_MISMATCH");
    const range = heightRange(entries);
    if (manifest.firstHeight !== range.firstHeight || manifest.lastHeight !== range.lastHeight) {
      throw coded(prefix + "_HASH_MISMATCH");
    }
    const expectedId = computeSegmentId({
      store,
      identity,
      ordinal,
      recordCount: manifest.recordCount,
      firstSeq: manifest.firstSeq,
      lastSeq: manifest.lastSeq,
      previousHead: manifest.previousHead,
      chainHead: manifest.chainHead,
    });
    if (manifest.segmentId !== expectedId) throw coded(prefix + "_ID_MISMATCH");
    const normalizedEntries = entries.map((entry) => Object.freeze({ ...entry }));
    const normalized = Object.freeze({ ...manifest, entries: normalizedEntries });
    segments.push(normalized);
    previousHead = chainHead;
  }

  // Validate the segment head anchor. It detects deletion or rollback of the
  // newest segment even when the older segment files are internally valid.
  const headPath = join(dir, "head.json");
  const headCodes = segmentCodes(null, prefix);
  const headAnchor = loadHighWater(highWaterPath(headPath), {
    store: segmentStore(store),
    identity,
    codes: headCodes,
  });
  let headText;
  try {
    headText = readRegularFileText(headPath, {
      maxBytes: 4096,
      tooLargeCode: prefix + "_TOO_LARGE",
      unsafeCode: prefix + "_UNSAFE_FILE",
      readCode: prefix + "_READ_FAILED",
    });
  } catch (error) {
    throw error;
  }
  let head = null;
  if (headText === null) {
    if (headAnchor !== null) throw coded(prefix + "_ROLLBACK");
    if (segments.length > 0) {
      // Crash before the head anchor was written: recover the head from the
      // validated segment chain, then keep the anchor for later startups.
      head = Object.freeze({
        version: 1,
        store,
        identity,
        ordinal: segments[segments.length - 1].ordinal,
        chainHead: previousHead,
        recordCount: segments.reduce((sum, s) => sum + s.recordCount, 0),
      });
      writeSegmentHead(dir, store, identity, head);
    }
  } else {
    try {
      head = parseJsonWithoutDuplicateKeys(headText);
    } catch (error) {
      throw coded(prefix + "_CORRUPT_JSON", error);
    }
    if (!head || typeof head !== "object" || Array.isArray(head) ||
        Object.keys(head).sort().join("|") !== [...HEAD_KEYS].sort().join("|") ||
        head.version !== 1 || head.store !== store || head.identity !== identity ||
        !Number.isSafeInteger(head.ordinal) || head.ordinal < 1 ||
        typeof head.chainHead !== "string" || !/^[0-9a-f]{64}$/.test(head.chainHead) ||
        !Number.isSafeInteger(head.recordCount) || head.recordCount < 1) {
      throw coded(prefix + "_CORRUPT");
    }
    if (head.identity !== identity) throw coded(prefix + "_IDENTITY_MISMATCH");
    try {
      verifyHighWater({
        anchor: headAnchor,
        sequence: head.ordinal,
        stateHash: sha256Hex(headText),
        codes: headCodes,
        stateExists: true,
        allowMissingEmpty: false,
      });
    } catch (error) {
      throw coded(prefix + "_ROLLBACK", error);
    }
    if (segments.length === 0 || head.ordinal > segments.length ||
        segments[head.ordinal - 1].chainHead !== head.chainHead) {
      throw coded(prefix + "_ROLLBACK");
    }
    if (head.ordinal < segments.length) {
      // A segment exists beyond the recorded head. This is the crash window
      // after a segment write and before the head update; rebuild the head.
      head = Object.freeze({
        version: 1,
        store,
        identity,
        ordinal: segments.length,
        chainHead: previousHead,
        recordCount: segments.reduce((sum, s) => sum + s.recordCount, 0),
      });
      writeSegmentHead(dir, store, identity, head);
    }
  }
  return {
    segments,
    head,
    chainHead: previousHead,
    ordinal: segments.length === 0 ? 0 : segments[segments.length - 1].ordinal,
  };
}

function writeSegmentHead(dir, store, identity, head) {
  const headPath = join(dir, "head.json");
  const text = JSON.stringify(head);
  try {
    atomicWriteFile(headPath, text, { mode: 0o600 });
    atomicWriteHighWater(highWaterPath(headPath), {
      store: segmentStore(store),
      identity,
      sequence: head.ordinal,
      stateHash: sha256Hex(text),
    });
  } catch (error) {
    throw coded(store.toUpperCase().replace(/[^A-Z0-9]/g, "_") + "_SEGMENT_WRITE_FAILED", error);
  }
}

export function ensureSegmentDirectory(path, prefix) {
  const dir = segmentDirectory(path);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw coded(prefix + "_UNSAFE_FILE");
  } catch (error) {
    if (typeof error?.code === "string" && error.code.startsWith(prefix + "_")) throw error;
    throw coded(prefix + "_WRITE_FAILED", error);
  }
  return dir;
}

export function buildSealedManifest({
  store, identity, ordinal, entries, previousChainHead, prefix,
}) {
  const sorted = [...entries].sort((a, b) => a.seq - b.seq);
  if (sorted.length === 0) throw coded(prefix + "_CORRUPT");
  let chainHead = previousChainHead;
  let previousSeq = null;
  for (const entry of sorted) {
    if (previousSeq !== null && entry.seq <= previousSeq) throw coded(prefix + "_CORRUPT_SEQUENCE");
    previousSeq = entry.seq;
    chainHead = nextChainHead(chainHead, entry, store, identity);
  }
  const range = heightRange(sorted);
  const manifest = {
    version: 1,
    store,
    identity,
    segmentId: "",
    ordinal,
    recordCount: sorted.length,
    firstSeq: sorted[0].seq,
    lastSeq: sorted[sorted.length - 1].seq,
    firstHeight: range.firstHeight,
    lastHeight: range.lastHeight,
    previousHead: previousChainHead,
    chainHead,
    entries: sorted,
  };
  manifest.segmentId = computeSegmentId({
    store,
    identity,
    ordinal,
    recordCount: manifest.recordCount,
    firstSeq: manifest.firstSeq,
    lastSeq: manifest.lastSeq,
    previousHead: manifest.previousHead,
    chainHead: manifest.chainHead,
  });
  return Object.freeze(manifest);
}

export function writeSealedManifest(path, store, identity, manifest, { prefix, atomicWrite, atomicWriteAnchor, compress = true }) {
  const dir = ensureSegmentDirectory(path, prefix);
  const file = join(dir, segmentFileName(manifest.ordinal));
  let text;
  try {
    text = encodeSealedManifest(manifest, { compress });
  } catch (error) {
    if (typeof error?.code === "string" && error.code.startsWith(prefix + "_")) throw error;
    throw coded(prefix + "_WRITE_FAILED", error);
  }
  const stateHash = sha256Hex(text);
  try {
    atomicWrite(file, text, { mode: 0o600 });
  } catch (error) {
    throw coded(prefix + "_WRITE_FAILED", error);
  }
  try {
    atomicWriteAnchor(highWaterPath(file), {
      store,
      identity,
      sequence: manifest.ordinal,
      stateHash,
    });
  } catch (error) {
    throw coded(prefix + "_WRITE_FAILED", error);
  }
  return file;
}

export function updateSegmentHead(path, store, identity, manifest, totalRecordCount) {
  const dir = segmentDirectory(path);
  const head = {
    version: 1,
    store,
    identity,
    ordinal: manifest.ordinal,
    chainHead: manifest.chainHead,
    recordCount: totalRecordCount,
  };
  const headPath = join(dir, "head.json");
  const text = JSON.stringify(head);
  try {
    atomicWriteFile(headPath, text, { mode: 0o600 });
    atomicWriteHighWater(highWaterPath(headPath), {
      store: segmentStore(store),
      identity,
      sequence: manifest.ordinal,
      stateHash: sha256Hex(text),
    });
  } catch (error) {
    throw coded(store.toUpperCase().replace(/[^A-Z0-9]/g, "_") + "_SEGMENT_WRITE_FAILED", error);
  }
  return head;
}

export function removeTempSegmentFiles(path, prefix) {
  const dir = segmentDirectory(path);
  try {
    for (const name of readdirSync(dir)) {
      if (name.startsWith(".tmp-")) {
        try { unlinkSync(join(dir, name)); } catch { /* best effort */ }
      }
    }
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw coded(prefix + "_READ_FAILED", error);
  }
}
