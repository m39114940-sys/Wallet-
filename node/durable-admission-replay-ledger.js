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
import { dirname, resolve } from "node:path";
import { createHash } from "node:crypto";

const ZERO_HASH = "0".repeat(64);
const HEX32 = /^[0-9a-f]{64}$/;
const MAX_RECORDS_DEFAULT = 1_000_000;
const MAX_FILE_BYTES_DEFAULT = 64 * 1024 * 1024;
const STORE_NAME = "admission-replay-ledger";

const CODES = Object.freeze({
  corrupt: "ADMISSION_LEDGER_CORRUPT",
  corruptJson: "ADMISSION_LEDGER_CORRUPT_JSON",
  hashMismatch: "ADMISSION_LEDGER_CORRUPT_HASH",
  sequence: "ADMISSION_LEDGER_CORRUPT_SEQUENCE",
  tooLarge: "ADMISSION_LEDGER_TOO_LARGE",
  unsafe: "ADMISSION_LEDGER_UNSAFE_FILE",
  readFailed: "ADMISSION_LEDGER_READ_FAILED",
  partialTail: "ADMISSION_LEDGER_PARTIAL_TAIL",
  duplicateNonce: "ADMISSION_LEDGER_DUPLICATE_NONCE",
  capacity: "ADMISSION_LEDGER_CAPACITY_EXCEEDED",
  rollback: "ADMISSION_LEDGER_ROLLBACK",
  identityMismatch: "ADMISSION_LEDGER_IDENTITY_MISMATCH",
  highwaterMissing: "ADMISSION_LEDGER_SIDECAR_MISSING",
  highwaterCorrupt: "ADMISSION_LEDGER_SIDECAR_CORRUPT",
  highwaterTooLarge: "ADMISSION_LEDGER_SIDECAR_TOO_LARGE",
  highwaterHashMismatch: "ADMISSION_LEDGER_HASH_MISMATCH",
  stateMissing: "ADMISSION_LEDGER_STATE_MISSING",
  writeFailed: "ADMISSION_LEDGER_WRITE_FAILED",
  highwaterWriteFailed: "ADMISSION_LEDGER_SIDECAR_WRITE_FAILED",
});

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function failWithMessage(code, cause) {
  const error = new Error(`${code}: ${cause?.message ?? String(cause)}`);
  error.code = code;
  error.cause = cause;
  throw error;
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
      Object.getPrototypeOf(record) !== Object.prototype) fail(CODES.corrupt);
  const keys = Reflect.ownKeys(record);
  const expected = ["sequence", "previousHash", "challengeNonce", "expiresAt", "proofDigest", "recordHash"];
  if (keys.length !== expected.length || keys.some((key) => !expected.includes(key))) fail(CODES.corrupt);
  for (const key of expected) {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) fail(CODES.corrupt);
  }
  if (record.sequence !== expectedSequence ||
      record.previousHash !== previousHash) {
    fail(CODES.sequence);
  }
  if (typeof record.challengeNonce !== "string" || !/^[0-9a-f]{32}$/.test(record.challengeNonce) ||
      !Number.isSafeInteger(record.expiresAt) || record.expiresAt < 0 ||
      typeof record.proofDigest !== "string" || !HEX32.test(record.proofDigest) ||
      typeof record.recordHash !== "string" || !HEX32.test(record.recordHash)) {
    fail(CODES.corrupt);
  }
  const { recordHash: supplied, ...body } = record;
  if (recordHash(body) !== supplied) fail(CODES.hashMismatch);
}

export class DurableAdmissionReplayLedger {
  #closed = false;
  #failed = false;
  #sequence = 0;
  #lastHash = ZERO_HASH;
  #nonces = new Set();
  #maxRecords;
  #maxFileBytes;
  #storageLock;
  #identity;
  #anchorPath;
  #stateText;

  constructor(path, {
    maxRecords = MAX_RECORDS_DEFAULT,
    storageLock,
    identity = null,
    maxFileBytes = MAX_FILE_BYTES_DEFAULT,
  } = {}) {
    if (typeof path !== "string" || path.length === 0 ||
        !Number.isSafeInteger(maxRecords) || maxRecords < 1 ||
        (identity !== null && (typeof identity !== "string" || identity.length === 0 ||
          identity.length > 256)) ||
        !Number.isSafeInteger(maxFileBytes) || maxFileBytes < 1) {
      fail("ADMISSION_LEDGER_CONFIG_INVALID");
    }
    if (storageLock === null || typeof storageLock !== "object" ||
        typeof storageLock.token !== "string" || storageLock.token.length === 0 ||
        typeof storageLock.dataDirectory !== "string" ||
        typeof storageLock.assertHeld !== "function" ||
        resolve(dirname(path)) !== resolve(storageLock.dataDirectory)) {
      fail("ADMISSION_LEDGER_STORAGE_LOCK_REQUIRED");
    }
    this.path = path;
    this.#maxRecords = maxRecords;
    this.#maxFileBytes = maxFileBytes;
    this.#storageLock = storageLock;
    this.#identity = identity ?? "local";
    this.#anchorPath = highWaterPath(path);
    this.#assertStorageLock();
    let contents;
    try {
      contents = readRegularFileText(path, {
        maxBytes: maxFileBytes,
        tooLargeCode: CODES.tooLarge,
        unsafeCode: CODES.unsafe,
        readCode: CODES.readFailed,
        symlinkCode: "ELOOP",
      });
    } catch (error) {
      if (typeof error?.code === "string" && error.code.startsWith("ADMISSION_LEDGER_")) throw error;
      throw error;
    }
    let anchor;
    try {
      anchor = loadHighWater(this.#anchorPath, {
        store: STORE_NAME,
        identity: identity,
        codes: CODES,
      });
    } catch (error) {
      if (typeof error?.code === "string" && error.code.startsWith("ADMISSION_LEDGER_")) throw error;
      failWithMessage(CODES.highwaterCorrupt, error);
    }
    if (contents === null) {
      if (anchor !== null) fail(CODES.stateMissing);
      contents = "";
    } else {
      if (identity === null && anchor !== null) this.#identity = anchor.identity;
      if (contents.length > 0 && !contents.endsWith("\n")) fail(CODES.partialTail);
      const lines = contents.length === 0 ? [] : contents.slice(0, -1).split("\n");
      if (lines.length > this.#maxRecords) fail(CODES.capacity);
      for (const line of lines) {
        let record;
        try { record = JSON.parse(line); } catch (error) {
          failWithMessage(CODES.corruptJson, error);
        }
        validateRecord(record, this.#sequence + 1, this.#lastHash);
        if (this.#nonces.has(record.challengeNonce)) fail(CODES.duplicateNonce);
        this.#nonces.add(record.challengeNonce);
        this.#sequence = record.sequence;
        this.#lastHash = record.recordHash;
      }
    }
    let check;
    try {
      check = verifyHighWater({
        anchor,
        sequence: this.#sequence,
        stateHash: sha256Hex(contents),
        codes: CODES,
        stateExists: contents.length > 0,
      });
    } catch (error) {
      if (typeof error?.code === "string" && error.code.startsWith("ADMISSION_LEDGER_")) throw error;
      throw error;
    }
    this.#stateText = contents;
    if (check.needsAnchor) {
      try {
        atomicWriteHighWater(this.#anchorPath, {
          store: STORE_NAME,
          identity: this.#identity,
          sequence: this.#sequence,
          stateHash: sha256Hex(contents),
        });
      } catch (error) {
        failWithMessage(CODES.highwaterWriteFailed, error);
      }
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

  verificationSummary() {
    return storageVerificationSummary("admission-replay-ledger", this.#sequence, {
      entries: this.#sequence,
      bytes: Buffer.byteLength(this.#stateText ?? "", "utf8"),
    });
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
    if (this.#sequence >= this.#maxRecords) fail(CODES.capacity);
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
    const nextText = this.#stateText + line;
    if (Buffer.byteLength(nextText, "utf8") > this.#maxFileBytes) fail(CODES.tooLarge);
    try {
      // Recheck immediately before the durable write and again before reporting success.
      this.#assertStorageLock();
      atomicWriteFile(this.path, nextText, { mode: 0o600 });
      atomicWriteHighWater(this.#anchorPath, {
        store: STORE_NAME,
        identity: this.#identity,
        sequence: record.sequence,
        stateHash: sha256Hex(nextText),
      });
      this.#assertStorageLock();
    } catch (error) {
      // Any uncertain write result makes in-memory state unsafe. A failed state
      // rename leaves the previous good file in place; the next startup verifies it.
      this.#failed = true;
      if (typeof error?.code === "string" && error.code.startsWith("ADMISSION_LEDGER_")) throw error;
      failWithMessage(CODES.writeFailed, error);
    }
    this.#stateText = nextText;
    this.#nonces.add(input.challengeNonce);
    this.#sequence = record.sequence;
    this.#lastHash = record.recordHash;
    return Object.freeze({ accepted: true, sequence: this.#sequence, recordHash: this.#lastHash });
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
  }
}
