// Crash-safe file helpers for durable security stores.
//
// Writes go to an exclusive sibling temp file, are fully written and fsynced,
// atomically renamed over the target, then the parent directory is fsynced.
// The high-water sidecar records the store identity, monotonic sequence and
// SHA-256 of the exact state bytes. It detects an old or foreign state file
// restored while the newer sidecar survives; a whole-directory restore of both
// files is still out of scope without an independent anchor.
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join, basename } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { readBoundedFileDescriptor } from "./bounded-file.js";
import { parseJsonWithoutDuplicateKeys } from "./strict-json.js";

const HASH = /^[0-9a-f]{64}$/;
const MAX_HIGHWATER_BYTES = 4096;
const HIGHWATER_KEYS = ["identity", "sequence", "stateHash", "store", "version"];

export function sha256Hex(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function syncDirectory(directory) {
  if (process.platform === "win32") return;
  const fd = openSync(directory, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

// Caller wraps thrown I/O errors with a store-specific stable reason code.
export function atomicWriteFile(path, data, { mode = 0o600, directory = null } = {}) {
  const targetDir = directory ?? dirname(path);
  const temporary = join(
    targetDir,
    `.tmp-${basename(path)}-${process.pid}-${randomBytes(8).toString("hex")}`,
  );
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(String(data), "utf8");
  let fd;
  let renamed = false;
  try {
    fd = openSync(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL |
        (constants.O_NOFOLLOW ?? 0),
      mode,
    );
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.isSymbolicLink()) {
      throw new Error("ATOMIC_STORE_TEMP_INVALID");
    }
    let offset = 0;
    while (offset < bytes.length) {
      const written = writeSync(fd, bytes, offset, bytes.length - offset);
      if (written <= 0) throw new Error("ATOMIC_STORE_SHORT_WRITE");
      offset += written;
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temporary, path);
    renamed = true;
    syncDirectory(targetDir);
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* preserve the original write error */ }
    }
    if (!renamed) {
      try { unlinkSync(temporary); } catch { /* best-effort temp cleanup */ }
    }
    throw error;
  }
}

// Reads a bounded regular non-symlink file without following a swapped path.
// Returns null when the path is absent. Error classification is caller-owned.
export function readRegularFileText(path, { maxBytes, tooLargeCode, unsafeCode, readCode, missingCode = null, symlinkCode = null }) {
  let before;
  try {
    before = lstatSync(path);
  } catch (error) {
    if (error?.code === "ENOENT" && missingCode !== null) {
      const missing = new Error(missingCode);
      missing.code = missingCode;
      throw missing;
    }
    if (error?.code === "ENOENT") return null;
    const readError = new Error(readCode);
    readError.code = readCode;
    readError.cause = error;
    throw readError;
  }
  if (!before.isFile() || before.isSymbolicLink()) {
    const code = before.isSymbolicLink() && symlinkCode !== null ? symlinkCode : unsafeCode;
    const unsafe = new Error(code);
    unsafe.code = code;
    throw unsafe;
  }
  if (!Number.isSafeInteger(before.size) || before.size > maxBytes) {
    const tooLarge = new Error(tooLargeCode);
    tooLarge.code = tooLargeCode;
    throw tooLarge;
  }
  let fd;
  let text;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(fd);
    if (!opened.isFile() || process.platform !== "win32" && (opened.dev !== before.dev || opened.ino !== before.ino) ||
        opened.size !== before.size || opened.size > maxBytes) {
      const unsafe = new Error(unsafeCode);
      unsafe.code = unsafeCode;
      throw unsafe;
    }
    try {
      text = readBoundedFileDescriptor(fd, maxBytes, "store state", opened.size);
    } catch (error) {
      const tooLarge = new Error(tooLargeCode);
      tooLarge.code = tooLargeCode;
      tooLarge.cause = error;
      throw tooLarge;
    }
    const after = fstatSync(fd);
    let pathAfter;
    try { pathAfter = lstatSync(path); } catch (error) {
      const readError = new Error(readCode);
      readError.code = readCode;
      readError.cause = error;
      throw readError;
    }
    if (!after.isFile() || !pathAfter.isFile() || pathAfter.isSymbolicLink() ||
        process.platform !== "win32" && (after.dev !== opened.dev || after.ino !== opened.ino) ||
        process.platform !== "win32" && (pathAfter.dev !== opened.dev || pathAfter.ino !== opened.ino) ||
        after.size !== opened.size) {
      const unsafe = new Error(unsafeCode);
      unsafe.code = unsafeCode;
      throw unsafe;
    }
    return text;
  } catch (error) {
    if ([tooLargeCode, unsafeCode, readCode].includes(error?.code)) throw error;
    const readError = new Error(readCode);
    readError.code = readCode;
    readError.cause = error;
    throw readError;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function highWaterPath(path) {
  return path + ".highwater.json";
}

export function atomicWriteHighWater(anchorPath, { store, identity, sequence, stateHash }) {
  if (typeof store !== "string" || store.length === 0 ||
      typeof identity !== "string" || identity.length === 0 ||
      !Number.isSafeInteger(sequence) || sequence < 0 ||
      typeof stateHash !== "string" || !HASH.test(stateHash)) {
    const error = new Error("HIGHWATER_RECORD_INVALID");
    error.code = "HIGHWATER_RECORD_INVALID";
    throw error;
  }
  const document = { version: 1, store, identity, sequence, stateHash };
  atomicWriteFile(anchorPath, JSON.stringify(document) + "\n", { mode: 0o600 });
}

// Returns null when no sidecar exists. The caller checks sequence and hash
// against the validated state using verifyHighWater().
export function loadHighWater(anchorPath, { store, identity, codes, maxBytes = MAX_HIGHWATER_BYTES }) {
  const text = readRegularFileText(anchorPath, {
    maxBytes,
    tooLargeCode: codes.highwaterTooLarge,
    unsafeCode: codes.highwaterCorrupt,
    readCode: codes.highwaterCorrupt,
  });
  if (text === null) return null;
  let document;
  try {
    document = parseJsonWithoutDuplicateKeys(text);
  } catch (error) {
    const corrupt = new Error(codes.highwaterCorrupt);
    corrupt.code = codes.highwaterCorrupt;
    corrupt.cause = error;
    throw corrupt;
  }
  if (!document || typeof document !== "object" || Array.isArray(document) ||
      Object.keys(document).sort().join("|") !== HIGHWATER_KEYS.join("|") ||
      document.version !== 1 || document.store !== store ||
      typeof document.identity !== "string" || document.identity.length === 0 ||
      !Number.isSafeInteger(document.sequence) || document.sequence < 0 ||
      typeof document.stateHash !== "string" || !HASH.test(document.stateHash)) {
    const corrupt = new Error(codes.highwaterCorrupt);
    corrupt.code = codes.highwaterCorrupt;
    throw corrupt;
  }
  if (identity !== null && identity !== undefined && document.identity !== identity) {
    const mismatch = new Error(codes.identityMismatch);
    mismatch.code = codes.identityMismatch;
    throw mismatch;
  }
  return document;
}

// `sequence` is the validated state's monotonic record count/counter.
// A state behind the sidecar is a rollback. A state behind by more than one,
// or a sidecar with no state file, fails closed as corrupt. Exactly one record
// ahead is the crash window after the state rename and before the sidecar
// rename; it is accepted and the caller must rewrite the sidecar.
export function verifyHighWater({
  anchor,
  sequence,
  stateHash,
  codes,
  allowMissingEmpty = true,
  stateExists = true,
}) {
  if (anchor === null) {
    if (!stateExists) return Object.freeze({ needsAnchor: false });
    if (allowMissingEmpty && sequence === 0) return Object.freeze({ needsAnchor: false });
    const missing = new Error(codes.highwaterMissing);
    missing.code = codes.highwaterMissing;
    throw missing;
  }
  if (!stateExists) {
    const missing = new Error(codes.stateMissing ?? codes.rollback);
    missing.code = codes.stateMissing ?? codes.rollback;
    throw missing;
  }
  if (sequence < anchor.sequence) {
    const rollback = new Error(codes.rollback);
    rollback.code = codes.rollback;
    throw rollback;
  }
  if (sequence === anchor.sequence) {
    if (stateHash !== anchor.stateHash) {
      const mismatch = new Error(codes.hashMismatch);
      mismatch.code = codes.hashMismatch;
      throw mismatch;
    }
    return Object.freeze({ needsAnchor: false });
  }
  if (sequence === anchor.sequence + 1) return Object.freeze({ needsAnchor: true });
  const corrupt = new Error(codes.highwaterCorrupt);
  corrupt.code = codes.highwaterCorrupt;
  throw corrupt;
}

export function storageVerificationSummary(name, sequence, usage = null) {
  const summary = { name, status: "verified", sequence };
  if (usage !== null && typeof usage === "object") {
    if (Number.isSafeInteger(usage.entries) && usage.entries >= 0) summary.entries = usage.entries;
    if (Number.isSafeInteger(usage.bytes) && usage.bytes >= 0) summary.bytes = usage.bytes;
  }
  return Object.freeze(summary);
}
