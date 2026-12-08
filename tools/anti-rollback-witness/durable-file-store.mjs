import {
  constants, closeSync, existsSync, fstatSync, fsyncSync, lstatSync,
  openSync, readSync, renameSync, unlinkSync, writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { InMemoryWitnessReferenceModel } from "./reference-model.mjs";

const FORMAT_VERSION = 1;
const MAX_WITNESS_FILE_BYTES = 1024 * 1024;
const fail = (code) => {
  const error = new Error(code);
  error.code = code;
  return error;
};

function readBounded(fd, io) {
  const buffer = Buffer.allocUnsafe(MAX_WITNESS_FILE_BYTES + 1);
  let offset = 0;
  while (offset < buffer.length) {
    const count = io.readSync(fd, buffer, offset, buffer.length - offset, null);
    if (!Number.isSafeInteger(count) || count < 0) {
      throw fail("WITNESS_FILE_READ_FAILED");
    }
    if (count === 0) break;
    offset += count;
  }
  if (offset > MAX_WITNESS_FILE_BYTES) throw fail("WITNESS_FILE_INVALID");
  return buffer.subarray(0, offset).toString("utf8");
}

function syncDirectory(path, io) {
  if (process.platform === "win32") return;
  const fd = io.openSync(path, "r");
  try { io.fsyncSync(fd); } finally { io.closeSync(fd); }
}

/**
 * Single-process, file-backed witness prototype.
 * No inter-process lock, external freshness anchor, authenticated checkpoint,
 * quorum, receipt signature, or protection against restoring an old snapshot.
 * Never use this class to gate production signing.
 */
export class DurableFileWitnessPrototype {
  constructor({ filePath, policyGeneration = 1, io = null }) {
    if (typeof filePath !== "string" || filePath.length === 0) {
      throw new TypeError("WITNESS_FILE_PATH_INVALID");
    }
    this.filePath = filePath;
    this.policyGeneration = policyGeneration;
    this.io = io ?? { openSync, readSync, writeSync, fsyncSync, closeSync, renameSync };
    this.model = null;
    this.poisoned = false;
  }

  initialize({ createIfMissing = false } = {}) {
    if (this.model) throw new Error("WITNESS_ALREADY_INITIALIZED");
    if (!existsSync(this.filePath)) {
      if (!createIfMissing) throw fail("WITNESS_FILE_MISSING");
      this.model = new InMemoryWitnessReferenceModel({
        policyGeneration: this.policyGeneration,
      });
      this.#persistOrPoison(this.model.snapshotForTest());
      return;
    }

    const stat = lstatSync(this.filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_WITNESS_FILE_BYTES) {
      throw fail("WITNESS_FILE_INVALID");
    }
    const fd = this.io.openSync(this.filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    let raw;
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino ||
          opened.size > MAX_WITNESS_FILE_BYTES) {
        throw fail("WITNESS_FILE_INVALID");
      }
      raw = readBounded(fd, this.io);
    } finally { this.io.closeSync(fd); }

    let parsed;
    try { parsed = JSON.parse(raw); } catch { throw fail("WITNESS_FILE_CORRUPT"); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
        Object.keys(parsed).length !== 2 ||
        !Object.hasOwn(parsed, "formatVersion") ||
        !Object.hasOwn(parsed, "snapshot") ||
        parsed.formatVersion !== FORMAT_VERSION) {
      throw fail("WITNESS_FILE_FORMAT_INVALID");
    }
    const restored = InMemoryWitnessReferenceModel.restoreForTest(parsed.snapshot);
    if (restored.policyGeneration !== this.policyGeneration) {
      throw fail("WITNESS_POLICY_GENERATION_STALE");
    }
    this.model = restored;
  }

  reserve(request) {
    this.#assertReady();
    const before = this.model.snapshotForTest();
    try {
      const result = this.model.reserve(request);
      this.#persistOrPoison(this.model.snapshotForTest());
      return result;
    } catch (error) {
      if (error?.code === "WITNESS_SLOT_CONFLICT") {
        try {
          this.#persistOrPoison(this.model.snapshotForTest());
        } catch {
          this.model = InMemoryWitnessReferenceModel.restoreForTest(before);
          throw fail("WITNESS_DURABILITY_UNKNOWN");
        }
        throw error;
      }
      if (!this.poisoned) this.model = InMemoryWitnessReferenceModel.restoreForTest(before);
      throw error;
    }
  }

  reconcile(request) {
    this.#assertReady();
    return this.model.reconcile(request);
  }

  snapshotForTest() {
    this.#assertReady();
    return this.model.snapshotForTest();
  }

  #assertReady() {
    if (this.poisoned) throw fail("WITNESS_DURABILITY_UNKNOWN");
    if (!this.model) throw fail("WITNESS_NOT_INITIALIZED");
  }

  #persistOrPoison(snapshot) {
    const directory = dirname(this.filePath);
    const temporary = join(directory, ".witness-" + randomUUID() + ".tmp");
    let renamed = false;
    try {
      const fd = this.io.openSync(temporary, "wx", 0o600);
      try {
        const bytes = Buffer.from(JSON.stringify({
          formatVersion: FORMAT_VERSION,
          snapshot,
        }), "utf8");
        let offset = 0;
        while (offset < bytes.length) {
          const count = this.io.writeSync(fd, bytes, offset, bytes.length - offset);
          if (!Number.isInteger(count) || count <= 0) {
            throw fail("WITNESS_WRITE_INCOMPLETE");
          }
          offset += count;
        }
        this.io.fsyncSync(fd);
      } finally { this.io.closeSync(fd); }
      this.io.renameSync(temporary, this.filePath);
      renamed = true;
      syncDirectory(directory, this.io);
    } catch {
      this.poisoned = true;
      throw fail(renamed ? "WITNESS_DURABILITY_UNKNOWN" : "WITNESS_DURABILITY_FAILED");
    } finally {
      try { unlinkSync(temporary); } catch { /* best-effort temp cleanup */ }
    }
  }
}
