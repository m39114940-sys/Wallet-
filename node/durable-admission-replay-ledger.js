import {
  constants,
  closeSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { createHash } from "node:crypto";

const ZERO_HASH = "0".repeat(64);
const HEX32 = /^[0-9a-f]{64}$/;
const MAX_RECORDS_DEFAULT = 1_000_000;

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function syncDirectory(path) {
  // POSIX filesystems require the parent directory to be synced for a newly
  // created journal entry to survive a sudden power loss. Windows does not
  // expose the same directory-fsync contract through this API.
  if (process.platform === "win32") return;
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function canonical(record) {
  return JSON.stringify({
    sequence: record.sequence,
    previousHash: record.previousHash,
    challengeNonce: record.challengeNonce,
    expiresAt: record.expiresAt,
    proofDigest: record.proofDigest,
  });
}

function recordHash(record) {
  return createHash("sha256").update("SNN-ADMISSION-REPLAY-LEDGER-V1|", "utf8")
    .update(canonical(record), "utf8").digest("hex");
}

function validateRecord(record, expectedSequence, previousHash) {
  if (!record || typeof record !== "object" || Array.isArray(record) ||
      Object.getPrototypeOf(record) !== Object.prototype) fail("ADMISSION_LEDGER_CORRUPT");
  const keys = Reflect.ownKeys(record);
  const expected = ["sequence", "previousHash", "challengeNonce", "expiresAt", "proofDigest", "recordHash"];
  if (keys.length !== expected.length || keys.some((key) => !expected.includes(key))) fail("ADMISSION_LEDGER_CORRUPT");
  for (const key of expected) {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) fail("ADMISSION_LEDGER_CORRUPT");
  }
  if (record.sequence !== expectedSequence ||
      record.previousHash !== previousHash ||
      typeof record.challengeNonce !== "string" || !/^[0-9a-f]{32}$/.test(record.challengeNonce) ||
      !Number.isSafeInteger(record.expiresAt) || record.expiresAt < 0 ||
      typeof record.proofDigest !== "string" || !HEX32.test(record.proofDigest) ||
      typeof record.recordHash !== "string" || !HEX32.test(record.recordHash)) {
    fail("ADMISSION_LEDGER_CORRUPT");
  }
  const { recordHash: supplied, ...body } = record;
  if (recordHash(body) !== supplied) fail("ADMISSION_LEDGER_CORRUPT");
}

export class DurableAdmissionReplayLedger {
  #fd;
  #closed = false;
  #failed = false;
  #sequence = 0;
  #lastHash = ZERO_HASH;
  #nonces = new Set();
  #maxRecords;
  #storageLock;

  constructor(path, { maxRecords = MAX_RECORDS_DEFAULT, storageLock } = {}) {
    if (typeof path !== "string" || path.length === 0 ||
        !Number.isSafeInteger(maxRecords) || maxRecords < 1) fail("ADMISSION_LEDGER_CONFIG_INVALID");
    if (storageLock === null || typeof storageLock !== "object" ||
        typeof storageLock.token !== "string" || storageLock.token.length === 0 ||
        typeof storageLock.dataDirectory !== "string" ||
        typeof storageLock.assertHeld !== "function" ||
        resolve(dirname(path)) !== resolve(storageLock.dataDirectory)) {
      fail("ADMISSION_LEDGER_STORAGE_LOCK_REQUIRED");
    }
    this.#maxRecords = maxRecords;
    this.#storageLock = storageLock;
    this.#assertStorageLock();
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const noFollow = constants.O_NOFOLLOW ?? 0;
    // Create exclusively so we can distinguish a first-time journal from an
    // existing one. A successful file fsync does not by itself make the new
    // directory entry durable across a sudden power loss.
    let created = false;
    try {
      this.#fd = openSync(path, constants.O_CREAT | constants.O_EXCL |
        constants.O_RDWR | constants.O_APPEND | noFollow, 0o600);
      created = true;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      this.#fd = openSync(path, constants.O_RDWR | constants.O_APPEND | noFollow);
    }
    if (created) {
      try {
        syncDirectory(dirname(path));
      } catch (error) {
        closeSync(this.#fd);
        this.#closed = true;
        throw error;
      }
    }
    try {
      const stat = fstatSync(this.#fd);
      if (!stat.isFile()) fail("ADMISSION_LEDGER_NOT_REGULAR_FILE");
      fchmodSync(this.#fd, 0o600);
      const contents = readFileSync(this.#fd, "utf8");
      if (contents.length > 0 && !contents.endsWith("\n")) fail("ADMISSION_LEDGER_PARTIAL_TAIL");
      const lines = contents.length === 0 ? [] : contents.slice(0, -1).split("\n");
      if (lines.length > this.#maxRecords) fail("ADMISSION_LEDGER_CAPACITY_EXCEEDED");
      for (const line of lines) {
        let record;
        try { record = JSON.parse(line); } catch { fail("ADMISSION_LEDGER_CORRUPT"); }
        validateRecord(record, this.#sequence + 1, this.#lastHash);
        if (this.#nonces.has(record.challengeNonce)) fail("ADMISSION_LEDGER_DUPLICATE_NONCE");
        this.#nonces.add(record.challengeNonce);
        this.#sequence = record.sequence;
        this.#lastHash = record.recordHash;
      }
    } catch (error) {
      closeSync(this.#fd);
      this.#closed = true;
      throw error;
    }
  }

  #assertStorageLock() {
    try {
      this.#storageLock.assertHeld();
    } catch {
      this.#failed = true;
      fail("ADMISSION_LEDGER_STORAGE_LOCK_LOST");
    }
  }

  get size() {
    this.#assertStorageLock();
    return this.#sequence;
  }

  consume(untrustedInput) {
    if (this.#closed) fail("ADMISSION_LEDGER_CLOSED");
    if (this.#failed) fail("ADMISSION_LEDGER_POISONED");
    this.#assertStorageLock();
    if (!untrustedInput || typeof untrustedInput !== "object" || Array.isArray(untrustedInput) ||
        Object.getPrototypeOf(untrustedInput) !== Object.prototype) fail("ADMISSION_LEDGER_INPUT_INVALID");
    const keys = Reflect.ownKeys(untrustedInput);
    const expected = ["challengeNonce", "expiresAt", "proofDigest"];
    if (keys.length !== expected.length || keys.some((key) => !expected.includes(key))) fail("ADMISSION_LEDGER_INPUT_INVALID");
    const input = Object.create(null);
    for (const key of expected) {
      const descriptor = Object.getOwnPropertyDescriptor(untrustedInput, key);
      if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) fail("ADMISSION_LEDGER_INPUT_INVALID");
      input[key] = descriptor.value;
    }
    if (typeof input.challengeNonce !== "string" || !/^[0-9a-f]{32}$/.test(input.challengeNonce) ||
        !Number.isSafeInteger(input.expiresAt) || input.expiresAt < 0 ||
        typeof input.proofDigest !== "string" || !HEX32.test(input.proofDigest)) {
      fail("ADMISSION_LEDGER_INPUT_INVALID");
    }
    if (this.#nonces.has(input.challengeNonce)) fail("ADMISSION_REPLAY_DETECTED");
    if (this.#sequence >= this.#maxRecords) fail("ADMISSION_LEDGER_CAPACITY_EXCEEDED");
    const body = {
      sequence: this.#sequence + 1,
      previousHash: this.#lastHash,
      challengeNonce: input.challengeNonce,
      expiresAt: input.expiresAt,
      proofDigest: input.proofDigest,
    };
    const record = { ...body, recordHash: recordHash(body) };
    const line = canonical(record).slice(0, -1) +
      `,"recordHash":"${record.recordHash}"}\n`;
    try {
      // Recheck immediately before the durable write and again before reporting success.
      this.#assertStorageLock();
      let offset = 0;
      while (offset < line.length) {
        const written = writeSync(this.#fd, line.slice(offset), null, "utf8");
        if (written <= 0) fail("ADMISSION_LEDGER_WRITE_FAILED");
        offset += written;
      }
      fsyncSync(this.#fd);
      this.#assertStorageLock();
    } catch (error) {
      // A partial append or uncertain fsync result makes in-memory state unsafe.
      // Require restart and full ledger reconciliation before another consume.
      this.#failed = true;
      throw error;
    }
    this.#nonces.add(input.challengeNonce);
    this.#sequence = record.sequence;
    this.#lastHash = record.recordHash;
    return Object.freeze({ accepted: true, sequence: this.#sequence, recordHash: this.#lastHash });
  }

  close() {
    if (this.#closed) return;
    try {
      if (!this.#failed) fsyncSync(this.#fd);
    } finally {
      closeSync(this.#fd);
      this.#closed = true;
    }
  }
}
