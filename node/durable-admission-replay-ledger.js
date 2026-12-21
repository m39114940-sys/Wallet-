import {
  constants,
  closeSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";
import { hostname } from "node:os";
import { createHash, randomUUID } from "node:crypto";

const ZERO_HASH = "0".repeat(64);
const HEX32 = /^[0-9a-f]{64}$/;
const MAX_RECORDS_DEFAULT = 1_000_000;

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function writeAll(fd, value) {
  let offset = 0;
  while (offset < value.length) {
    const written = writeSync(fd, value.slice(offset), null, "utf8");
    if (written <= 0) fail("ADMISSION_LEDGER_WRITE_FAILED");
    offset += written;
  }
}

/**
 * Acquire an OS-level exclusive lock. O_CREAT|O_EXCL is atomic on supported
 * local filesystems. A leftover lock is deliberately NOT reclaimed based on
 * PID/age because PID reuse and host restarts make automatic stale-lock
 * detection unsafe. Recovery is an operator action after proving no writer
 * owns the ledger.
 */
function acquireExclusiveLock(lockPath) {
  const flags = constants.O_CREAT | constants.O_EXCL | constants.O_RDWR |
    (constants.O_NOFOLLOW ?? 0);
  let fd;
  try {
    fd = openSync(lockPath, flags, 0o600);
  } catch (error) {
    if (error?.code === "EEXIST") fail("ADMISSION_LEDGER_LOCKED");
    throw error;
  }

  try {
    fchmodSync(fd, 0o600);
    const lockInfo = {
      version: 1,
      pid: process.pid,
      hostname: hostname(),
      token: randomUUID(),
      createdAt: Date.now(),
    };
    writeAll(fd, JSON.stringify(lockInfo) + "\n");
    fsyncSync(fd);
    const stat = fstatSync(fd);
    return { fd, path: lockPath, dev: stat.dev, ino: stat.ino };
  } catch (error) {
    try {
      const fdStat = fstatSync(fd);
      const pathStat = lstatSync(lockPath);
      if (fdStat.dev === pathStat.dev && fdStat.ino === pathStat.ino) unlinkSync(lockPath);
    } catch { /* Preserve the acquisition error; a leftover lock fails closed. */ }
    try { closeSync(fd); } catch { /* Preserve the acquisition error. */ }
    throw error;
  }
}

function releaseExclusiveLock(lock) {
  if (!lock) return;
  let ownershipMatches = false;
  try {
    const fdStat = fstatSync(lock.fd);
    const pathStat = lstatSync(lock.path);
    ownershipMatches = pathStat.isFile() &&
      fdStat.dev === pathStat.dev && fdStat.ino === pathStat.ino;
    if (ownershipMatches) unlinkSync(lock.path);
  } finally {
    closeSync(lock.fd);
  }
  if (!ownershipMatches) fail("ADMISSION_LEDGER_LOCK_OWNERSHIP_LOST");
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
  #lock;
  #closed = false;
  #failed = false;
  #sequence = 0;
  #lastHash = ZERO_HASH;
  #nonces = new Set();
  #maxRecords;

  constructor(path, { maxRecords = MAX_RECORDS_DEFAULT } = {}) {
    if (typeof path !== "string" || path.length === 0 ||
        !Number.isSafeInteger(maxRecords) || maxRecords < 1) fail("ADMISSION_LEDGER_CONFIG_INVALID");
    this.#maxRecords = maxRecords;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });

    // Lock before opening/scanning the ledger: no second process may build a
    // stale in-memory nonce set while another writer is appending.
    this.#lock = acquireExclusiveLock(`${path}.lock`);
    try {
      const flags = constants.O_CREAT | constants.O_RDWR | constants.O_APPEND |
        (constants.O_NOFOLLOW ?? 0);
      this.#fd = openSync(path, flags, 0o600);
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
      if (this.#fd !== undefined) {
        try { closeSync(this.#fd); } catch { /* Preserve the original error. */ }
      }
      this.#closed = true;
      try { releaseExclusiveLock(this.#lock); } catch { /* A leftover lock fails closed. */ }
      this.#lock = undefined;
      throw error;
    }
  }

  get size() { return this.#sequence; }

  consume(untrustedInput) {
    if (this.#closed) fail("ADMISSION_LEDGER_CLOSED");
    if (this.#failed) fail("ADMISSION_LEDGER_POISONED");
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
      `,\"recordHash\":\"${record.recordHash}\"}\n`;
    try {
      writeAll(this.#fd, line);
      fsyncSync(this.#fd);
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
    let closeError;
    try {
      if (!this.#failed) fsyncSync(this.#fd);
    } catch (error) {
      this.#failed = true;
      closeError = error;
    }
    try { closeSync(this.#fd); } catch (error) { closeError ??= error; }
    this.#closed = true;
    try { releaseExclusiveLock(this.#lock); } catch (error) { closeError ??= error; }
    this.#lock = undefined;
    if (closeError) throw closeError;
  }
}
