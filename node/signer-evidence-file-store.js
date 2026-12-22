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
import { createHash } from "node:crypto";
import fs from "node:fs";
import { isAbsolute, join, parse, resolve, sep } from "node:path";
import { readBoundedFileDescriptor } from "./bounded-file.js";
import { startupEvidenceDigest } from "./signer-startup-evidence-gate.js";

const CURRENT_UID = typeof process.getuid === "function" ? process.getuid() : null;
const DESCRIPTOR_DIRECTORY = process.platform === "linux"
  ? "/proc/self/fd"
  : process.platform === "darwin" || process.platform.endsWith("bsd")
    ? "/dev/fd"
    : null;
const MAX_SCOPE_FILE_BYTES = 16 * 1024 * 1024;
const HASH = /^[0-9a-f]{64}$/;

function coded(code, cause) {
  const error = new Error(code);
  error.code = code;
  if (cause) error.cause = cause;
  return error;
}

function sameFile(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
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

// Returns the parsed records for a scope, oldest first. A corrupt line throws, so the gate
// fails closed instead of reading past damage.
function readRecords(base, scope) {
  const path = join(base, scopeFileName(scope));
  let before;
  try {
    before = fs.lstatSync(path);
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw coded("EVIDENCE_STORE_READ_FAILED", error);
  }
  assertOwnedPrivateFile(before);
  if (before.size > MAX_SCOPE_FILE_BYTES) throw coded("EVIDENCE_STORE_TOO_LARGE");
  let fd;
  let text;
  try {
    fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const opened = fs.fstatSync(fd);
    assertOwnedPrivateFile(opened);
    if (!sameFile(before, opened) || opened.size !== before.size ||
        opened.size > MAX_SCOPE_FILE_BYTES) {
      throw coded("EVIDENCE_STORE_STATE_INVALID");
    }
    try {
      text = readBoundedFileDescriptor(fd, MAX_SCOPE_FILE_BYTES, "evidence record", opened.size);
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
  const lines = text.split("\n").filter((line) => line.length > 0);
  return lines.map((line) => {
    try {
      return JSON.parse(line);
    } catch (error) {
      throw coded("EVIDENCE_STORE_CORRUPT", error);
    }
  });
}

export class FileEvidenceStore {
  /**
   * @param {string} dir         existing absolute directory that holds the scope files
   * @param {object} [options]
   * @param {number} [options.lockAttempts=50]   attempts to take the lock before LOCK_BUSY
   * @param {number} [options.lockDelayMs=10]    delay between attempts
   */
  constructor(dir, { lockAttempts = 50, lockDelayMs = 10 } = {}) {
    if (CURRENT_UID === null || !DESCRIPTOR_DIRECTORY ||
        !fs.constants.O_NOFOLLOW || !fs.constants.O_DIRECTORY ||
        typeof dir !== "string" || dir.length === 0 || dir.length > 4096 || !isAbsolute(dir)) {
      throw coded("EVIDENCE_STORE_DIR_INVALID");
    }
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
      return await this.#withDirectory(async (base) => {
        const records = readRecords(base, scope);
        return records.length === 0 ? null : records[records.length - 1];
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
          const records = readRecords(base, scope);
          const current = records.length === 0 ? null : records[records.length - 1];
          const currentDigest = current === null ? null : startupEvidenceDigest(current);
          if (currentDigest !== expectedPriorDigest) throw coded("PRIOR_MISMATCH");
          const path = join(base, scopeFileName(scope));
          const line = Buffer.from(JSON.stringify(record) + "\n", "utf8");
          let existing;
          try {
            existing = fs.lstatSync(path);
          } catch (error) {
            if (error?.code !== "ENOENT") throw coded("EVIDENCE_STORE_WRITE_FAILED", error);
          }
          if (existing) {
            assertOwnedPrivateFile(existing);
            if (existing.size + line.length > MAX_SCOPE_FILE_BYTES) {
              throw coded("EVIDENCE_STORE_TOO_LARGE");
            }
          } else if (line.length > MAX_SCOPE_FILE_BYTES) {
            throw coded("EVIDENCE_STORE_TOO_LARGE");
          }
          const isNewFile = existing === undefined;
          let fd;
          try {
            fd = fs.openSync(
              path,
              fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT |
                fs.constants.O_NOFOLLOW,
              0o600,
            );
            const opened = fs.fstatSync(fd);
            assertOwnedPrivateFile(opened);
            const pathStat = fs.lstatSync(path);
            assertOwnedPrivateFile(pathStat);
            if (!sameFile(opened, pathStat) || (existing && !sameFile(opened, existing))) {
              throw coded("EVIDENCE_STORE_STATE_INVALID");
            }
            fs.writeSync(fd, line, 0, line.length);
            fs.fsyncSync(fd);
            const after = fs.fstatSync(fd);
            if (!sameFile(opened, after)) throw coded("EVIDENCE_STORE_STATE_INVALID");
          } catch (error) {
            if (error?.code === "EVIDENCE_STORE_STATE_INVALID" ||
                error?.code === "EVIDENCE_STORE_TOO_LARGE") throw error;
            if (error?.code === "ENOENT" || error?.code === "ELOOP") {
              throw coded("EVIDENCE_STORE_STATE_INVALID");
            }
            throw coded("EVIDENCE_STORE_WRITE_FAILED", error);
          } finally {
            if (fd !== undefined) fs.closeSync(fd);
          }
          if (isNewFile) fs.fsyncSync(dirFd);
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
