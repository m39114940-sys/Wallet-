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
// Cross-process exclusion uses an exclusive lock file (`<file>.lock`, created with O_EXCL).
// If a process dies while holding the lock, the lock stays and every later append fails closed
// with LOCK_BUSY. Clearing it is an operator action: confirm no signer process is running for
// that scope, then remove the lock file. The store never deletes locks on its own.
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { startupEvidenceDigest } from "./signer-startup-evidence-gate.js";

function coded(code, cause) {
  const error = new Error(code);
  error.code = code;
  if (cause) error.cause = cause;
  return error;
}

function scopeFile(dir, scope) {
  return join(dir, createHash("sha256").update(scope, "utf8").digest("hex") + ".jsonl");
}

async function fsyncDir(dir) {
  const handle = await fs.open(dir, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export class FileEvidenceStore {
  /**
   * @param {string} dir         directory that holds the scope files (must exist)
   * @param {object} [options]
   * @param {number} [options.lockAttempts=50]   attempts to take the lock before LOCK_BUSY
   * @param {number} [options.lockDelayMs=10]    delay between attempts
   */
  constructor(dir, { lockAttempts = 50, lockDelayMs = 10 } = {}) {
    if (typeof dir !== "string" || dir.length === 0) throw coded("EVIDENCE_STORE_DIR_INVALID");
    this.dir = dir;
    this.lockAttempts = lockAttempts;
    this.lockDelayMs = lockDelayMs;
  }

  // Returns the parsed records for a scope, oldest first. A corrupt line throws, so the gate
  // fails closed instead of reading past damage.
  async #records(scope) {
    let text;
    try {
      text = await fs.readFile(scopeFile(this.dir, scope), "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw coded("EVIDENCE_STORE_READ_FAILED", error);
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

  async latest(scope) {
    const records = await this.#records(scope);
    return records.length === 0 ? null : records[records.length - 1];
  }

  async #lock(file) {
    const lockPath = file + ".lock";
    for (let attempt = 0; attempt < this.lockAttempts; attempt += 1) {
      try {
        const handle = await fs.open(lockPath, "wx");
        await handle.close();
        return lockPath;
      } catch (error) {
        if (error.code !== "EEXIST") throw coded("EVIDENCE_STORE_LOCK_FAILED", error);
        await new Promise((resolve) => setTimeout(resolve, this.lockDelayMs));
      }
    }
    throw coded("EVIDENCE_STORE_LOCK_BUSY");
  }

  async appendIfPrior(expectedPriorDigest, record) {
    if (expectedPriorDigest !== null && !/^[0-9a-f]{64}$/.test(expectedPriorDigest)) {
      throw coded("EVIDENCE_STORE_INPUT_INVALID");
    }
    const scope = record.chainId + "|" + record.validator + "|" + record.signerInstanceId;
    const file = scopeFile(this.dir, scope);
    const lockPath = await this.#lock(file);
    try {
      const records = await this.#records(scope);
      const current = records.length === 0 ? null : records[records.length - 1];
      const currentDigest = current === null ? null : startupEvidenceDigest(current);
      if (currentDigest !== expectedPriorDigest) {
        throw coded("PRIOR_MISMATCH");
      }
      const isNewFile = records.length === 0 && !(await exists(file));
      const handle = await fs.open(file, "a");
      try {
        await handle.writeFile(JSON.stringify(record) + "\n", "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      if (isNewFile) await fsyncDir(this.dir);
    } finally {
      await fs.unlink(lockPath).catch(() => {});
    }
  }
}

async function exists(path) {
  try {
    await fs.access(path);
    return true;
  } catch {
    return false;
  }
}
