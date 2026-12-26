// File-backed durable store for the startup-evidence gate (node/signer-startup-evidence-gate.js).
//
// It implements the gate's store contract:
//   latest(scope)                       -> newest record for the scope, or null
//   appendIfPrior(expectedDigest, rec)  -> compare-and-append; PRIOR_MISMATCH if the newest
//                                          record's digest differs from expectedDigest
//
// Layout: one JSON-lines file per scope under `dir`, named by the SHA-256 of the scope.
// Records are only ever appended, never rewritten. Every append is fsynced before it returns,
// and the directory is fsynced when a new scope file is created.
//
// Filesystem hardening (single-host boundary only):
// - The state directory and its ancestors are inspected with lstat: symlinked or non-directory
//   ancestors are refused, the final directory must be owned by the current user and must not
//   grant group or other access, and shared writable ancestors are accepted only when they are
//   root-owned with the sticky bit (for example /tmp).
// - All record and lock operations go through an opened directory descriptor (/proc/self/fd on
//   Linux, /dev/fd on supported BSD/macOS systems) and are compared with the opened file
//   descriptor. A replaced directory path or record path fails closed instead of being followed.
// - Records and lock files must be private regular single-link files owned by the current user.
//   Symlinks, hard links, unsafe modes and foreign owners are refused.
//
// This remains a local file store: it cannot detect restoration of an older, internally valid
// copy of the directory and is not an independent monotonic anchor. Platforms without POSIX
// ownership/mode metadata, O_NOFOLLOW, O_DIRECTORY and a descriptor filesystem fail closed.
//
// Cross-process exclusion uses an exclusive lock file (`<file>.lock`, created with O_EXCL).
// If a process dies while holding the lock, the lock stays and every later append fails closed
// with LOCK_BUSY. Clearing it is an operator action: confirm no signer process is running for
// that scope, then remove the lock file. The store never deletes locks on its own.
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import { isAbsolute, join, parse, resolve, sep } from "node:path";
import { readBoundedFileDescriptor } from "./bounded-file.js";
import { startupEvidenceDigest } from "./signer-startup-evidence-gate.js";
import { parseJsonWithoutDuplicateKeys } from "./strict-json.js";
import { sha256Hex, storageVerificationSummary, verifyHighWater } from "./atomic-store-file.js";

const CURRENT_UID = typeof process.getuid === "function" ? process.getuid() : null;
const DESCRIPTOR_DIRECTORY = process.platform === "linux"
  ? "/proc/self/fd"
  : process.platform === "darwin" || process.platform.endsWith("bsd")
    ? "/dev/fd"
    : null;
const MAX_SCOPE_FILE_BYTES = 16 * 1024 * 1024;
const MAX_ANCHOR_FILE_BYTES = 4096;
const HASH = /^[0-9a-f]{64}$/;
const STORE_NAME = "signer-evidence-file-store";
const ANCHOR_KEYS = ["identity", "sequence", "stateHash", "store", "version"];
const CODES = Object.freeze({
  partialTail: "EVIDENCE_STORE_PARTIAL_TAIL",
  corrupt: "EVIDENCE_STORE_CORRUPT",
  duplicate: "EVIDENCE_STORE_CORRUPT_DUPLICATE",
  tooLarge: "EVIDENCE_STORE_TOO_LARGE",
  identityMismatch: "EVIDENCE_STORE_IDENTITY_MISMATCH",
  rollback: "EVIDENCE_STORE_ROLLBACK",
  hashMismatch: "EVIDENCE_STORE_HASH_MISMATCH",
  highwaterMissing: "EVIDENCE_STORE_SIDECAR_MISSING",
  highwaterCorrupt: "EVIDENCE_STORE_SIDECAR_CORRUPT",
  highwaterTooLarge: "EVIDENCE_STORE_SIDECAR_TOO_LARGE",
  stateMissing: "EVIDENCE_STORE_STATE_MISSING",
  writeFailed: "EVIDENCE_STORE_WRITE_FAILED",
  recordBudget: "EVIDENCE_STORE_RECORD_BUDGET_EXCEEDED",
});

function coded(code, cause) {
  const error = new Error(code);
  error.code = code;
  if (cause) error.cause = cause;
  return error;
}

function sameFile(left, right) {
  return process.platform === "win32" || (left.dev === right.dev && left.ino === right.ino);
}

function assertOwnedPrivateFile(stat) {
  if (!stat.isFile() || stat.isSymbolicLink() ||
      stat.uid !== CURRENT_UID || (stat.mode & 0o077) !== 0 || stat.nlink !== 1) {
    throw coded("EVIDENCE_STORE_STATE_INVALID");
  }
}

function assertSecureDirectory(stat, { final = false } = {}) {
  if (!stat.isDirectory() || stat.isSymbolicLink() ||
      (final && stat.uid !== CURRENT_UID) ||
      (final && (stat.mode & 0o077) !== 0)) {
    throw coded("EVIDENCE_STORE_DIR_INVALID");
  }
}

function inspectSecureDirectory(directory) {
  const absolute = resolve(directory);
  const { root } = parse(absolute);
  let current = root;
  for (const component of absolute.slice(root.length).split(sep).filter(Boolean)) {
    current = join(current, component);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      throw coded("EVIDENCE_STORE_DIR_INVALID", error);
    }
    const isFinalDirectory = current === absolute;
    assertSecureDirectory(stat, { final: isFinalDirectory });
    const writableByOthers = (stat.mode & 0o022) !== 0;
    const protectedSharedDirectory = stat.uid === 0 && (stat.mode & 0o1000) !== 0;
    if (!isFinalDirectory && writableByOthers && !protectedSharedDirectory) {
      throw coded("EVIDENCE_STORE_DIR_INVALID");
    }
  }
  const finalStat = fs.lstatSync(absolute);
  assertSecureDirectory(finalStat, { final: true });
  return finalStat;
}

function openDirectoryFd(directory, expectedIdentity, mismatchCode) {
  let pathStat;
  try {
    pathStat = inspectSecureDirectory(directory);
  } catch (error) {
    throw coded(mismatchCode, error);
  }
  if (!sameFile(pathStat, expectedIdentity)) throw coded(mismatchCode);
  let fd;
  try {
    fd = fs.openSync(
      directory,
      fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW,
    );
    const opened = fs.fstatSync(fd);
    assertSecureDirectory(opened, { final: true });
    if (!sameFile(opened, expectedIdentity) || !sameFile(opened, pathStat)) {
      throw coded(mismatchCode);
    }
    return fd;
  } catch (error) {
    if (fd !== undefined) fs.closeSync(fd);
    if (error?.code === mismatchCode) throw error;
    throw coded(mismatchCode, error);
  }
}

function assertDirectoryCurrent(directory, fd, identity) {
  let pathStat;
  let opened;
  try {
    pathStat = inspectSecureDirectory(directory);
    opened = fs.fstatSync(fd);
  } catch (error) {
    throw coded("EVIDENCE_STORE_DIRECTORY_CHANGED", error);
  }
  if (!sameFile(pathStat, identity) || !sameFile(opened, identity)) {
    throw coded("EVIDENCE_STORE_DIRECTORY_CHANGED");
  }
}

function scopeFileName(scope) {
  return createHash("sha256").update(scope, "utf8").digest("hex") + ".jsonl";
}

// Returns the parsed records and exact bytes for a scope. A corrupt, truncated,
// duplicate, oversized, unsafe, or foreign-identity file throws, so startup fails
// closed instead of reading past damage.
function readRecords(base, scope, maxFileBytes = MAX_SCOPE_FILE_BYTES, maxRecords = 1_000_000) {
  const path = join(base, scopeFileName(scope));
  let before;
  try {
    before = fs.lstatSync(path);
  } catch (error) {
    if (error?.code === "ENOENT") return { records: [], text: null };
    throw coded("EVIDENCE_STORE_READ_FAILED", error);
  }
  assertOwnedPrivateFile(before);
  if (before.size > maxFileBytes) throw coded("EVIDENCE_STORE_TOO_LARGE");
  let fd;
  let text;
  try {
    fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const opened = fs.fstatSync(fd);
    assertOwnedPrivateFile(opened);
    if (!sameFile(before, opened) || opened.size !== before.size ||
        opened.size > maxFileBytes) {
      throw coded("EVIDENCE_STORE_STATE_INVALID");
    }
    try {
      text = readBoundedFileDescriptor(fd, maxFileBytes, "evidence record", opened.size);
    } catch (error) {
      throw coded("EVIDENCE_STORE_STATE_INVALID", error);
    }
    const after = fs.fstatSync(fd);
    let pathAfter;
    try {
      pathAfter = fs.lstatSync(path);
    } catch (error) {
      throw coded("EVIDENCE_STORE_STATE_INVALID", error);
    }
    assertOwnedPrivateFile(pathAfter);
    if (!sameFile(opened, after) || !sameFile(opened, pathAfter) || after.size !== opened.size) {
      throw coded("EVIDENCE_STORE_STATE_INVALID");
    }
  } catch (error) {
    if (error?.code === "EVIDENCE_STORE_STATE_INVALID" ||
        error?.code === "EVIDENCE_STORE_TOO_LARGE") throw error;
    if (error?.code === "ENOENT" || error?.code === "ELOOP") {
      throw coded("EVIDENCE_STORE_STATE_INVALID");
    }
    throw coded("EVIDENCE_STORE_READ_FAILED", error);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  if (text.length > 0 && !text.endsWith("\n")) throw coded(CODES.partialTail);
  const lines = text.split("\n").filter((line) => line.length > 0);
  if (lines.length > maxRecords) throw coded(CODES.recordBudget);
  const seen = new Set();
  const records = lines.map((line) => {
    if (seen.has(line)) throw coded(CODES.duplicate);
    seen.add(line);
    let record;
    try {
      record = JSON.parse(line);
    } catch (error) {
      throw coded(CODES.corrupt, error);
    }
    if (!record || typeof record !== "object" || Array.isArray(record) ||
        typeof record.chainId !== "string" || typeof record.validator !== "string" ||
        typeof record.signerInstanceId !== "string" ||
        record.chainId + "|" + record.validator + "|" + record.signerInstanceId !== scope) {
      throw coded(CODES.identityMismatch);
    }
    return record;
  });
  return { records, text };
}

function readAnchor(base, scope) {
  const path = join(base, highWaterFileName(scope));
  let before;
  try {
    before = fs.lstatSync(path);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw coded("EVIDENCE_STORE_READ_FAILED", error);
  }
  assertOwnedPrivateFile(before);
  if (before.size > MAX_ANCHOR_FILE_BYTES) throw coded(CODES.highwaterTooLarge);
  let fd;
  let text;
  try {
    fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const opened = fs.fstatSync(fd);
    assertOwnedPrivateFile(opened);
    if (!sameFile(before, opened) || opened.size !== before.size ||
        opened.size > MAX_ANCHOR_FILE_BYTES) {
      throw coded("EVIDENCE_STORE_STATE_INVALID");
    }
    text = readBoundedFileDescriptor(fd, MAX_ANCHOR_FILE_BYTES, "evidence sidecar", opened.size);
    const after = fs.fstatSync(fd);
    const pathAfter = fs.lstatSync(path);
    assertOwnedPrivateFile(pathAfter);
    if (!sameFile(opened, after) || !sameFile(opened, pathAfter) || after.size !== opened.size) {
      throw coded("EVIDENCE_STORE_STATE_INVALID");
    }
  } catch (error) {
    if (error?.code === "EVIDENCE_STORE_STATE_INVALID" ||
        error?.code === CODES.highwaterTooLarge) throw error;
    throw coded(CODES.highwaterCorrupt, error);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  let document;
  try {
    document = parseJsonWithoutDuplicateKeys(text);
  } catch (error) {
    throw coded(CODES.highwaterCorrupt, error);
  }
  if (!document || typeof document !== "object" || Array.isArray(document) ||
      Object.keys(document).sort().join("|") !== ANCHOR_KEYS.join("|") ||
      document.version !== 1 || document.store !== STORE_NAME ||
      typeof document.identity !== "string" || document.identity.length === 0 ||
      !Number.isSafeInteger(document.sequence) || document.sequence < 0 ||
      typeof document.stateHash !== "string" || !HASH.test(document.stateHash)) {
    throw coded(CODES.highwaterCorrupt);
  }
  if (document.identity !== scope) throw coded(CODES.identityMismatch);
  return document;
}

function writeAtomicInDirectory(base, targetPath, text) {
  const temporary = join(base, `.tmp-${process.pid}-${randomBytes(8).toString("hex")}`);
  const bytes = Buffer.from(text, "utf8");
  let fd;
  let renamed = false;
  try {
    fd = fs.openSync(
      temporary,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL |
        fs.constants.O_NOFOLLOW,
      0o600,
    );
    assertOwnedPrivateFile(fs.fstatSync(fd));
    let offset = 0;
    while (offset < bytes.length) {
      const written = fs.writeSync(fd, bytes, offset, bytes.length - offset);
      if (written <= 0) throw new Error("EVIDENCE_STORE_SHORT_WRITE");
      offset += written;
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temporary, targetPath);
    renamed = true;
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* preserve original error */ }
    }
    if (!renamed) {
      try { fs.unlinkSync(temporary); } catch { /* best-effort temp cleanup */ }
    }
    if (error?.code === "EVIDENCE_STORE_STATE_INVALID" ||
        error?.code === CODES.writeFailed) throw error;
    throw coded(CODES.writeFailed, error);
  }
}

function highWaterFileName(scope) {
  return scopeFileName(scope) + ".highwater.json";
}

function writeAnchor(base, scope, sequence, stateHash, dirFd) {
  const document = {
    version: 1,
    store: STORE_NAME,
    identity: scope,
    sequence,
    stateHash,
  };
  writeAtomicInDirectory(base, join(base, highWaterFileName(scope)), JSON.stringify(document) + "\n");
  fs.fsyncSync(dirFd);
}

function verifyState(base, scope, loaded, dirFd) {
  const anchor = readAnchor(base, scope);
  const sequence = loaded.records.length;
  const stateHash = loaded.text === null ? sha256Hex("") : sha256Hex(loaded.text);
  const check = verifyHighWater({
    anchor,
    sequence,
    stateHash,
    codes: {
      rollback: CODES.rollback,
      hashMismatch: CODES.hashMismatch,
      highwaterMissing: CODES.highwaterMissing,
      highwaterCorrupt: CODES.highwaterCorrupt,
      stateMissing: CODES.stateMissing,
    },
    stateExists: loaded.text !== null,
    allowMissingEmpty: true,
  });
  if (check.needsAnchor) {
    writeAnchor(base, scope, sequence, stateHash, dirFd);
  }
  return anchor;
}

export class FileEvidenceStore {
  /**
   * @param {string} dir         existing absolute directory that holds the scope files
   * @param {object} [options]
   * @param {number} [options.lockAttempts=50]   attempts to take the lock before LOCK_BUSY
   * @param {number} [options.lockDelayMs=10]    delay between attempts
   */
  constructor(dir, { lockAttempts = 50, lockDelayMs = 10, maxFileBytes = MAX_SCOPE_FILE_BYTES, maxRecords = 1_000_000 } = {}) {
    if (CURRENT_UID === null || !DESCRIPTOR_DIRECTORY ||
        !fs.constants.O_NOFOLLOW || !fs.constants.O_DIRECTORY ||
        typeof dir !== "string" || dir.length === 0 || dir.length > 4096 || !isAbsolute(dir) ||
        !Number.isSafeInteger(maxFileBytes) || maxFileBytes < 1 ||
        !Number.isSafeInteger(maxRecords) || maxRecords < 1) {
      throw coded("EVIDENCE_STORE_DIR_INVALID");
    }
    this.maxFileBytes = maxFileBytes;
    this.maxRecords = maxRecords;
    this.dir = resolve(dir);
    let finalStat;
    let probeFd;
    try {
      finalStat = inspectSecureDirectory(this.dir);
      probeFd = openDirectoryFd(
        this.dir,
        { dev: finalStat.dev, ino: finalStat.ino },
        "EVIDENCE_STORE_DIR_INVALID",
      );
    } catch (error) {
      throw coded("EVIDENCE_STORE_DIR_INVALID", error);
    } finally {
      if (probeFd !== undefined) fs.closeSync(probeFd);
    }
    this.dirIdentity = { dev: finalStat.dev, ino: finalStat.ino };
    this.lockAttempts = lockAttempts;
    this.lockDelayMs = lockDelayMs;
  }

  async #withDirectory(operation) {
    let fd;
    try {
      fd = openDirectoryFd(this.dir, this.dirIdentity, "EVIDENCE_STORE_DIRECTORY_CHANGED");
      const base = join(DESCRIPTOR_DIRECTORY, String(fd));
      const result = await operation(base, fd);
      assertDirectoryCurrent(this.dir, fd, this.dirIdentity);
      return result;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  async latest(scope) {
    if (typeof scope !== "string") throw coded("EVIDENCE_STORE_INPUT_INVALID");
    try {
      return await this.#withDirectory(async (base, dirFd) => {
        const loaded = readRecords(base, scope, this.maxFileBytes, this.maxRecords);
        verifyState(base, scope, loaded, dirFd);
        return loaded.records.length === 0 ? null : loaded.records[loaded.records.length - 1];
      });
    } catch (error) {
      if (error && typeof error.code === "string") throw error;
      throw coded("EVIDENCE_STORE_READ_FAILED", error);
    }
  }

  async #acquireLock(base, scope) {
    const lockPath = join(base, scopeFileName(scope) + ".lock");
    for (let attempt = 0; attempt < this.lockAttempts; attempt += 1) {
      let fd;
      try {
        fd = fs.openSync(
          lockPath,
          fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL |
            fs.constants.O_NOFOLLOW,
          0o600,
        );
      } catch (error) {
        if (error?.code === "EEXIST") {
          await new Promise((resolveDelay) => setTimeout(resolveDelay, this.lockDelayMs));
          continue;
        }
        throw coded("EVIDENCE_STORE_LOCK_FAILED", error);
      }
      try {
        const opened = fs.fstatSync(fd);
        assertOwnedPrivateFile(opened);
        const pathStat = fs.lstatSync(lockPath);
        assertOwnedPrivateFile(pathStat);
        if (!sameFile(opened, pathStat)) throw coded("EVIDENCE_STORE_STATE_INVALID");
        fs.writeSync(fd, String(process.pid) + "\n");
        fs.fsyncSync(fd);
        return { path: lockPath, identity: { dev: opened.dev, ino: opened.ino } };
      } catch (error) {
        if (error?.code === "EVIDENCE_STORE_STATE_INVALID") throw error;
        throw coded("EVIDENCE_STORE_LOCK_FAILED", error);
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
    }
    throw coded("EVIDENCE_STORE_LOCK_BUSY");
  }

  #releaseLock(fd, lock) {
    assertDirectoryCurrent(this.dir, fd, this.dirIdentity);
    const current = fs.lstatSync(lock.path);
    assertOwnedPrivateFile(current);
    if (!sameFile(current, lock.identity)) throw coded("EVIDENCE_STORE_STATE_INVALID");
    fs.unlinkSync(lock.path);
    fs.fsyncSync(fd);
  }

  async appendIfPrior(expectedPriorDigest, record) {
    if (expectedPriorDigest !== null && !HASH.test(expectedPriorDigest)) {
      throw coded("EVIDENCE_STORE_INPUT_INVALID");
    }
    if (!record || typeof record !== "object" || Array.isArray(record) ||
        typeof record.chainId !== "string" || typeof record.validator !== "string" ||
        typeof record.signerInstanceId !== "string") {
      throw coded("EVIDENCE_STORE_INPUT_INVALID");
    }
    const scope = record.chainId + "|" + record.validator + "|" + record.signerInstanceId;
    try {
      await this.#withDirectory(async (base, dirFd) => {
        const lock = await this.#acquireLock(base, scope);
        let bodyError = null;
        try {
          const loaded = readRecords(base, scope, this.maxFileBytes, this.maxRecords);
          verifyState(base, scope, loaded, dirFd);
          const records = loaded.records;
          const current = records.length === 0 ? null : records[records.length - 1];
          const currentDigest = current === null ? null : startupEvidenceDigest(current);
          if (currentDigest !== expectedPriorDigest) throw coded("PRIOR_MISMATCH");
          if (records.length >= this.maxRecords) throw coded(CODES.recordBudget);
          const path = join(base, scopeFileName(scope));
          const line = JSON.stringify(record) + "\n";
          const nextText = (loaded.text ?? "") + line;
          if (Buffer.byteLength(nextText, "utf8") > this.maxFileBytes) {
            throw coded(CODES.tooLarge);
          }
          writeAtomicInDirectory(base, path, nextText);
          writeAnchor(base, scope, records.length + 1, sha256Hex(nextText), dirFd);
          assertDirectoryCurrent(this.dir, dirFd, this.dirIdentity);
        } catch (error) {
          bodyError = error;
          throw error;
        } finally {
          try {
            this.#releaseLock(dirFd, lock);
          } catch (error) {
            if (!bodyError) throw error;
          }
        }
      });
    } catch (error) {
      if (error?.code === "PRIOR_MISMATCH" ||
          (typeof error?.code === "string" && error.code.startsWith("EVIDENCE_STORE_"))) {
        throw error;
      }
      throw coded("EVIDENCE_STORE_WRITE_FAILED", error);
    }
  }
}
