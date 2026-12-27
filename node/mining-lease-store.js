// Durable single-writer store for proposer nonce leases and terminal mining
// submission responses. It is node-local: it does not change consensus rules or
// reward economics. ChainNode lease mode wires it into the work generator.
//
// The journal is append-only with a SHA-256 hash chain and fsyncs every accepted
// record before returning success. A second writer for the same file is refused.
// A stale lock after a crash fails closed; an operator must inspect the store.
import {
  constants,
  closeSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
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

const ZERO_HASH = "0".repeat(64);
const HASH = /^[0-9a-f]{64}$/;
const DOMAIN_RECORD = "SNN-MINING-LEASE-LEDGER-V1|";
const DOMAIN_LEASE_ID = "SNN-MINING-LEASE-ID-V1|";
const MAX_RECORDS_DEFAULT = 1_000_000;
const MAX_FILE_BYTES_DEFAULT = 64 * 1024 * 1024;
const STORE_NAME = "mining-lease-store";
const CODES = Object.freeze({
  store: "MINING_LEASE_STORE",
  corrupt: "MINING_LEASE_LEDGER_CORRUPT",
  corruptJson: "MINING_LEASE_LEDGER_CORRUPT_JSON",
  hashMismatch: "MINING_LEASE_LEDGER_CORRUPT_HASH",
  sequence: "MINING_LEASE_LEDGER_CORRUPT_SEQUENCE",
  duplicate: "MINING_LEASE_LEDGER_CORRUPT_DUPLICATE",
  tooLarge: "MINING_LEASE_LEDGER_TOO_LARGE",
  unsafe: "MINING_LEASE_STORE_IO_ERROR",
  readFailed: "MINING_LEASE_STORE_IO_ERROR",
  partialTail: "MINING_LEASE_LEDGER_PARTIAL_TAIL",
  full: "MINING_LEASE_STORE_FULL",
  rollback: "MINING_LEASE_STORE_ROLLBACK",
  identityMismatch: "MINING_LEASE_STORE_IDENTITY_MISMATCH",
  highwaterMissing: "MINING_LEASE_STORE_SIDECAR_MISSING",
  highwaterCorrupt: "MINING_LEASE_STORE_SIDECAR_CORRUPT",
  highwaterTooLarge: "MINING_LEASE_STORE_SIDECAR_TOO_LARGE",
  hashMismatchState: "MINING_LEASE_STORE_HASH_MISMATCH",
  stateMissing: "MINING_LEASE_STORE_STATE_MISSING",
  writeFailed: "MINING_LEASE_STORE_WRITE_FAILED",
  highwaterWriteFailed: "MINING_LEASE_STORE_SIDECAR_WRITE_FAILED",
});
const MAX_NONCE_COUNT = 1_000_000;
const MAX_RESPONSE_BYTES = 8192;
const MAX_RESPONSE_DEPTH = 8;
const MAX_RESPONSE_NODES = 512;

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function sameFile(left, right) {
  return Boolean(left && right && process.platform === "win32" || (left.dev === right.dev && left.ino === right.ino));
}

function snapshot(value, keys, code) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Object.prototype) fail(code);
  const own = Reflect.ownKeys(value);
  if (own.length !== keys.length || own.some((key) => !keys.includes(key))) fail(code);
  const copy = Object.create(null);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor) || descriptor.enumerable !== true) fail(code);
    copy[key] = descriptor.value;
  }
  return copy;
}

function canonicalJson(value) {
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (value !== null && typeof value === "object") {
    return "{" + Object.keys(value).sort()
      .map((key) => JSON.stringify(key) + ":" + canonicalJson(value[key])).join(",") + "}";
  }
  return JSON.stringify(value);
}

function cloneResponse(value, depth = 0, budget = { nodes: 0 }) {
  budget.nodes += 1;
  if (depth > MAX_RESPONSE_DEPTH || budget.nodes > MAX_RESPONSE_NODES) {
    fail("MINING_LEASE_RESPONSE_INVALID");
  }
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") {
    if (value.length > 1024) fail("MINING_LEASE_RESPONSE_INVALID");
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value) || !Number.isSafeInteger(value)) fail("MINING_LEASE_RESPONSE_INVALID");
    return value;
  }
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype || value.length > 128) {
      fail("MINING_LEASE_RESPONSE_INVALID");
    }
    const keys = Reflect.ownKeys(value);
    if (keys.some((key) => key !== "length" &&
        !(typeof key === "string" && /^(0|[1-9][0-9]*)$/.test(key)))) {
      fail("MINING_LEASE_RESPONSE_INVALID");
    }
    const copy = [];
    for (let index = 0; index < value.length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (!descriptor || !("value" in descriptor) || descriptor.enumerable !== true) {
        fail("MINING_LEASE_RESPONSE_INVALID");
      }
      copy.push(cloneResponse(descriptor.value, depth + 1, budget));
    }
    return copy;
  }
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const keys = Reflect.ownKeys(value);
    if (keys.length > 64) fail("MINING_LEASE_RESPONSE_INVALID");
    const copy = {};
    for (const key of keys) {
      if (typeof key !== "string" || key.length === 0 || key.length > 64) {
        fail("MINING_LEASE_RESPONSE_INVALID");
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !("value" in descriptor) || descriptor.enumerable !== true) {
        fail("MINING_LEASE_RESPONSE_INVALID");
      }
      copy[key] = cloneResponse(descriptor.value, depth + 1, budget);
    }
    return copy;
  }
  fail("MINING_LEASE_RESPONSE_INVALID");
}

function freezeDeep(value) {
  if (value && typeof value === "object") {
    for (const key of Object.keys(value)) freezeDeep(value[key]);
    Object.freeze(value);
  }
  return value;
}

function recordHash(body) {
  return createHash("sha256").update(DOMAIN_RECORD, "utf8")
    .update(canonicalJson(body), "utf8").digest("hex");
}

function leaseIdFor(jobId, proposerEpoch, minerId, requestId) {
  return createHash("sha256").update(DOMAIN_LEASE_ID, "utf8")
    .update([jobId, String(proposerEpoch), minerId, requestId].join("|"), "utf8")
    .digest("hex");
}

function requestKey(jobId, proposerEpoch, minerId, requestId) {
  return [jobId, String(proposerEpoch), minerId, requestId].join("|");
}

function validateHash(value, code) {
  if (typeof value !== "string" || !HASH.test(value)) fail(code);
}

function validateInteger(value, min, max, code) {
  if (!Number.isSafeInteger(value) || value < min || value > max) fail(code);
}

function failWrite(code, cause) {
  const error = new Error(`${code}: ${cause?.message ?? String(cause)}`);
  error.code = code;
  error.cause = cause;
  throw error;
}

function validateLeaseFields(record) {
  validateHash(record.leaseId, "MINING_LEASE_LEDGER_CORRUPT");
  validateHash(record.jobId, "MINING_LEASE_LEDGER_CORRUPT");
  validateInteger(record.proposerEpoch, 0, Number.MAX_SAFE_INTEGER, "MINING_LEASE_LEDGER_CORRUPT");
  validateHash(record.minerId, "MINING_LEASE_LEDGER_CORRUPT");
  validateHash(record.requestId, "MINING_LEASE_LEDGER_CORRUPT");
  validateInteger(record.nonceStart, 0, Number.MAX_SAFE_INTEGER, "MINING_LEASE_LEDGER_CORRUPT");
  validateInteger(record.nonceCount, 1, MAX_NONCE_COUNT, "MINING_LEASE_LEDGER_CORRUPT");
  validateInteger(record.expiresAt, 1, Number.MAX_SAFE_INTEGER, "MINING_LEASE_LEDGER_CORRUPT");
  validateInteger(record.createdAt, 0, Number.MAX_SAFE_INTEGER, "MINING_LEASE_LEDGER_CORRUPT");
  if (record.expiresAt <= record.createdAt || record.status !== "active" ||
      record.leaseId !== leaseIdFor(record.jobId, record.proposerEpoch, record.minerId, record.requestId)) {
    fail("MINING_LEASE_LEDGER_CORRUPT");
  }
}

function validateSubmissionFields(record) {
  validateHash(record.jobId, "MINING_LEASE_LEDGER_CORRUPT");
  validateInteger(record.proposerEpoch, 0, Number.MAX_SAFE_INTEGER, "MINING_LEASE_LEDGER_CORRUPT");
  validateHash(record.leaseId, "MINING_LEASE_LEDGER_CORRUPT");
  validateHash(record.minerId, "MINING_LEASE_LEDGER_CORRUPT");
  validateInteger(record.nonce, 0, Number.MAX_SAFE_INTEGER, "MINING_LEASE_LEDGER_CORRUPT");
  validateHash(record.hash, "MINING_LEASE_LEDGER_CORRUPT");
  validateInteger(record.submittedAt, 0, Number.MAX_SAFE_INTEGER, "MINING_LEASE_LEDGER_CORRUPT");
  let response;
  try { response = cloneResponse(record.response); } catch { fail("MINING_LEASE_LEDGER_CORRUPT"); }
  if (Buffer.byteLength(canonicalJson(response), "utf8") > MAX_RESPONSE_BYTES ||
      canonicalJson(response) !== canonicalJson(record.response)) fail("MINING_LEASE_LEDGER_CORRUPT");
}

const LEASE_KEYS = Object.freeze([
  "schemaVersion", "sequence", "previousHash", "type", "leaseId", "jobId",
  "proposerEpoch", "minerId", "requestId", "nonceStart", "nonceCount",
  "expiresAt", "createdAt", "status", "recordHash",
]);
const SUBMISSION_KEYS = Object.freeze([
  "schemaVersion", "sequence", "previousHash", "type", "jobId", "proposerEpoch",
  "leaseId", "minerId", "nonce", "hash", "response", "submittedAt", "recordHash",
]);

export class DurableMiningLeaseStore {
  #lockFd = null;
  #lockPath;
  #ledgerPath;
  #anchorPath;
  #identity;
  #maxFileBytes;
  #stateText = "";
  #lockIdentity = null;
  #closed = false;
  #failed = false;
  #sequence = 0;
  #lastHash = ZERO_HASH;
  #maxRecords;
  #leases = new Map();
  #requests = new Map();
  #submissions = new Map();
  #jobNonces = new Map();
  #cursors = new Map();

  constructor(path, {
    maxRecords = MAX_RECORDS_DEFAULT,
    identity = null,
    maxFileBytes = MAX_FILE_BYTES_DEFAULT,
  } = {}) {
    if (typeof path !== "string" || path.length === 0 || path.length > 4096 ||
        !Number.isSafeInteger(maxRecords) || maxRecords < 1 || maxRecords > MAX_RECORDS_DEFAULT ||
        (identity !== null && (typeof identity !== "string" || identity.length === 0 ||
          identity.length > 256)) ||
        !Number.isSafeInteger(maxFileBytes) || maxFileBytes < 1 ||
        !constants.O_NOFOLLOW && process.platform !== "win32") {
      fail("MINING_LEASE_CONFIG_INVALID");
    }
    this.#maxRecords = maxRecords;
    this.#maxFileBytes = maxFileBytes;
    this.#identity = identity ?? "local";
    const ledgerPath = resolve(path);
    this.#ledgerPath = ledgerPath;
    this.#anchorPath = highWaterPath(ledgerPath);
    this.#lockPath = ledgerPath + ".lock";
    try {
      mkdirSync(dirname(ledgerPath), { recursive: true, mode: 0o700 });
      try {
        this.#lockFd = openSync(this.#lockPath,
          constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600);
      } catch (error) {
        if (error?.code === "EEXIST") fail("MINING_LEASE_STORE_LOCKED");
        fail("MINING_LEASE_STORE_IO_ERROR");
      }
      const lockStat = fstatSync(this.#lockFd);
      if (!lockStat.isFile() || lockStat.isSymbolicLink()) fail("MINING_LEASE_STORE_IO_ERROR");
      if (process.platform !== "win32") {
        try { fchmodSync(this.#lockFd, 0o600); } catch { /* Windows has no POSIX mode bits */ }
      }
      this.#lockIdentity = { dev: lockStat.dev, ino: lockStat.ino };
      writeSync(this.#lockFd, `${process.pid}\n`);
      fsyncSync(this.#lockFd);

      let contents = readRegularFileText(ledgerPath, {
        maxBytes: maxFileBytes,
        tooLargeCode: CODES.tooLarge,
        unsafeCode: CODES.unsafe,
        readCode: CODES.readFailed,
      });
      const anchor = loadHighWater(this.#anchorPath, {
        store: STORE_NAME,
        identity,
        codes: {
          highwaterTooLarge: CODES.highwaterTooLarge,
          highwaterCorrupt: CODES.highwaterCorrupt,
          identityMismatch: CODES.identityMismatch,
        },
      });
      if (contents === null) {
                  if (anchor !== null) fail(CODES.stateMissing);
        contents = "";
      } else {
        if (identity === null && anchor !== null) this.#identity = anchor.identity;
        if (contents.length > 0 && !contents.endsWith("\n")) fail(CODES.partialTail);
        const lines = contents.length === 0 ? [] : contents.slice(0, -1).split("\n");
        if (lines.length > this.#maxRecords) fail(CODES.full);
        for (const line of lines) {
          let record;
          try { record = JSON.parse(line); } catch (error) {
            failWrite(CODES.corruptJson, error);
          }
          this.#loadRecord(record);
        }
      }
      const check = verifyHighWater({
        anchor,
        sequence: this.#sequence,
        stateHash: sha256Hex(contents),
        codes: {
          rollback: CODES.rollback,
          hashMismatch: CODES.hashMismatchState,
          highwaterMissing: CODES.highwaterMissing,
          highwaterCorrupt: CODES.highwaterCorrupt,
          stateMissing: CODES.stateMissing,
        },
        stateExists: contents.length > 0,
      });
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
          failWrite(CODES.highwaterWriteFailed, error);
        }
      }
    } catch (error) {
      this.#cleanupLock();
      throw typeof error?.code === "string" && error.code.startsWith("MINING_LEASE_")
        ? error
        : fail("MINING_LEASE_STORE_IO_ERROR");
    }
  }

  #cleanupLock() {
    try {
      if (this.#lockIdentity && sameFile(lstatSync(this.#lockPath), this.#lockIdentity)) {
        unlinkSync(this.#lockPath);
      }
    } catch { /* best effort during failed construction */ }
    if (this.#lockFd !== null) {
      try { closeSync(this.#lockFd); } catch { /* best effort */ }
      this.#lockFd = null;
    }
    this.#lockIdentity = null;
  }

  #loadRecord(record) {
    if (!record || typeof record !== "object" || Array.isArray(record) ||
        Object.getPrototypeOf(record) !== Object.prototype) fail("MINING_LEASE_LEDGER_CORRUPT");
    if (record.type !== "lease" && record.type !== "submission") fail("MINING_LEASE_LEDGER_CORRUPT");
    const keys = record.type === "lease" ? LEASE_KEYS : SUBMISSION_KEYS;
    const snapshotRecord = snapshot(record, keys, "MINING_LEASE_LEDGER_CORRUPT");
    if (snapshotRecord.schemaVersion !== 1 ||
        snapshotRecord.sequence !== this.#sequence + 1 ||
        snapshotRecord.previousHash !== this.#lastHash) fail(CODES.sequence);
    const { recordHash: supplied, ...body } = snapshotRecord;
    validateHash(supplied, CODES.corrupt);
    if (recordHash(body) !== supplied) fail(CODES.hashMismatch);

    if (snapshotRecord.type === "lease") {
      validateLeaseFields(snapshotRecord);
      const key = requestKey(snapshotRecord.jobId, snapshotRecord.proposerEpoch,
        snapshotRecord.minerId, snapshotRecord.requestId);
      if (this.#leases.has(snapshotRecord.leaseId) || this.#requests.has(key)) {
        fail(CODES.duplicate);
      }
      // Cursors are keyed by job only so a range can never be reissued for the
      // same job even if the proposer epoch changes.
      const cursorKey = snapshotRecord.jobId;
      const expectedStart = this.#cursors.get(cursorKey) ?? 0;
      const next = snapshotRecord.nonceStart + snapshotRecord.nonceCount;
      if (snapshotRecord.nonceStart !== expectedStart ||
          !Number.isSafeInteger(next) || next > Number.MAX_SAFE_INTEGER) {
        fail("MINING_LEASE_LEDGER_CORRUPT");
      }
      const lease = Object.freeze({
        leaseId: snapshotRecord.leaseId,
        jobId: snapshotRecord.jobId,
        proposerEpoch: snapshotRecord.proposerEpoch,
        minerId: snapshotRecord.minerId,
        requestId: snapshotRecord.requestId,
        nonceStart: snapshotRecord.nonceStart,
        nonceCount: snapshotRecord.nonceCount,
        expiresAt: snapshotRecord.expiresAt,
        createdAt: snapshotRecord.createdAt,
        status: "active",
      });
      this.#leases.set(lease.leaseId, lease);
      this.#requests.set(key, lease.leaseId);
      this.#cursors.set(cursorKey, next);
    } else {
      validateSubmissionFields(snapshotRecord);
      const lease = this.#leases.get(snapshotRecord.leaseId);
      if (!lease || this.#submissions.has(lease.leaseId) ||
          lease.jobId !== snapshotRecord.jobId ||
          lease.proposerEpoch !== snapshotRecord.proposerEpoch ||
          lease.minerId !== snapshotRecord.minerId ||
          snapshotRecord.nonce < lease.nonceStart ||
          snapshotRecord.nonce >= lease.nonceStart + lease.nonceCount ||
          snapshotRecord.submittedAt >= lease.expiresAt) {
        fail("MINING_LEASE_LEDGER_CORRUPT");
      }
      const jobNonceKey = snapshotRecord.jobId + "|" + String(snapshotRecord.nonce);
      if (this.#jobNonces.has(jobNonceKey)) fail(CODES.duplicate);
      const response = freezeDeep(cloneResponse(snapshotRecord.response));
      this.#submissions.set(lease.leaseId, Object.freeze({
        jobId: snapshotRecord.jobId,
        proposerEpoch: snapshotRecord.proposerEpoch,
        leaseId: snapshotRecord.leaseId,
        minerId: snapshotRecord.minerId,
        nonce: snapshotRecord.nonce,
        hash: snapshotRecord.hash,
        response,
        submittedAt: snapshotRecord.submittedAt,
      }));
      this.#jobNonces.set(jobNonceKey, lease.leaseId);
      this.#leases.set(lease.leaseId, Object.freeze({ ...lease, status: "accepted" }));
    }
    this.#sequence = snapshotRecord.sequence;
    this.#lastHash = supplied;
  }

  #assertOpen() {
    if (this.#closed) fail("MINING_LEASE_STORE_CLOSED");
    if (this.#failed) fail("MINING_LEASE_STORE_POISONED");
  }

  #append(body) {
    if (this.#sequence >= this.#maxRecords) fail(CODES.full);
    const record = { ...body, recordHash: recordHash(body) };
    const line = JSON.stringify(record) + "\n";
    const nextText = this.#stateText + line;
    if (Buffer.byteLength(nextText, "utf8") > this.#maxFileBytes) fail(CODES.tooLarge);
    try {
      atomicWriteFile(this.#ledgerPath, nextText, { mode: 0o600 });
      atomicWriteHighWater(this.#anchorPath, {
        store: STORE_NAME,
        identity: this.#identity,
        sequence: record.sequence,
        stateHash: sha256Hex(nextText),
      });
    } catch (error) {
      this.#failed = true;
      if (typeof error?.code === "string" && error.code.startsWith("MINING_LEASE_")) throw error;
      failWrite(CODES.writeFailed, error);
    }
    this.#stateText = nextText;
    this.#sequence = record.sequence;
    this.#lastHash = record.recordHash;
    return record;
  }

  allocateLease(untrustedInput) {
    this.#assertOpen();
    const input = snapshot(untrustedInput, [
      "jobId", "proposerEpoch", "minerId", "requestId", "nonceCount", "expiresAt", "now",
    ], "MINING_LEASE_INPUT_INVALID");
    validateHash(input.jobId, "MINING_LEASE_INPUT_INVALID");
    validateInteger(input.proposerEpoch, 0, Number.MAX_SAFE_INTEGER, "MINING_LEASE_INPUT_INVALID");
    validateHash(input.minerId, "MINING_LEASE_INPUT_INVALID");
    validateHash(input.requestId, "MINING_LEASE_INPUT_INVALID");
    validateInteger(input.nonceCount, 1, MAX_NONCE_COUNT, "MINING_LEASE_INPUT_INVALID");
    validateInteger(input.expiresAt, 1, Number.MAX_SAFE_INTEGER, "MINING_LEASE_INPUT_INVALID");
    validateInteger(input.now, 0, Number.MAX_SAFE_INTEGER, "MINING_LEASE_INPUT_INVALID");
    if (input.expiresAt <= input.now) fail("MINING_LEASE_EXPIRY_INVALID");

    const key = requestKey(input.jobId, input.proposerEpoch, input.minerId, input.requestId);
    const existingId = this.#requests.get(key);
    if (existingId !== undefined) {
      const existing = this.#leases.get(existingId);
      if (existing.nonceCount !== input.nonceCount || existing.expiresAt !== input.expiresAt) {
        fail("MINING_LEASE_REQUEST_CONFLICT");
      }
      return existing;
    }

    const cursorKey = input.jobId;
    const nonceStart = this.#cursors.get(cursorKey) ?? 0;
    const next = nonceStart + input.nonceCount;
    if (!Number.isSafeInteger(next) || next > Number.MAX_SAFE_INTEGER) {
      fail("MINING_LEASE_RANGE_EXHAUSTED");
    }
    const lease = {
      leaseId: leaseIdFor(input.jobId, input.proposerEpoch, input.minerId, input.requestId),
      jobId: input.jobId,
      proposerEpoch: input.proposerEpoch,
      minerId: input.minerId,
      requestId: input.requestId,
      nonceStart,
      nonceCount: input.nonceCount,
      expiresAt: input.expiresAt,
      createdAt: input.now,
      status: "active",
    };
    this.#append({
      schemaVersion: 1,
      sequence: this.#sequence + 1,
      previousHash: this.#lastHash,
      type: "lease",
      ...lease,
    });
    const frozen = Object.freeze(lease);
    this.#leases.set(frozen.leaseId, frozen);
    this.#requests.set(key, frozen.leaseId);
    this.#cursors.set(cursorKey, next);
    return frozen;
  }

  acceptSubmission(untrustedInput) {
    this.#assertOpen();
    const input = snapshot(untrustedInput, [
      "jobId", "proposerEpoch", "leaseId", "minerId", "nonce", "hash", "response", "now",
    ], "MINING_SUBMISSION_INPUT_INVALID");
    validateHash(input.jobId, "MINING_SUBMISSION_INPUT_INVALID");
    validateInteger(input.proposerEpoch, 0, Number.MAX_SAFE_INTEGER, "MINING_SUBMISSION_INPUT_INVALID");
    validateHash(input.leaseId, "MINING_SUBMISSION_INPUT_INVALID");
    validateHash(input.minerId, "MINING_SUBMISSION_INPUT_INVALID");
    validateInteger(input.nonce, 0, Number.MAX_SAFE_INTEGER, "MINING_SUBMISSION_INPUT_INVALID");
    validateHash(input.hash, "MINING_SUBMISSION_INPUT_INVALID");
    validateInteger(input.now, 0, Number.MAX_SAFE_INTEGER, "MINING_SUBMISSION_INPUT_INVALID");
    const response = cloneResponse(input.response);
    if (Buffer.byteLength(canonicalJson(response), "utf8") > MAX_RESPONSE_BYTES) {
      fail("MINING_LEASE_RESPONSE_INVALID");
    }

    const lease = this.#leases.get(input.leaseId);
    if (!lease || lease.jobId !== input.jobId || lease.proposerEpoch !== input.proposerEpoch ||
        lease.minerId !== input.minerId) fail("MINING_LEASE_UNKNOWN");
    const existing = this.#submissions.get(lease.leaseId);
    if (existing) {
      if (existing.nonce !== input.nonce || existing.hash !== input.hash) {
        fail("MINING_SUBMISSION_CONFLICT");
      }
      return freezeDeep(cloneResponse(existing.response));
    }
    if (input.now >= lease.expiresAt) fail("MINING_LEASE_EXPIRED");
    if (input.nonce < lease.nonceStart || input.nonce >= lease.nonceStart + lease.nonceCount) {
      fail("MINING_SUBMISSION_NONCE_OUT_OF_RANGE");
    }
    const jobNonceKey = input.jobId + "|" + String(input.nonce);
    if (this.#jobNonces.has(jobNonceKey)) fail("MINING_SUBMISSION_DUPLICATE");

    this.#append({
      schemaVersion: 1,
      sequence: this.#sequence + 1,
      previousHash: this.#lastHash,
      type: "submission",
      jobId: input.jobId,
      proposerEpoch: input.proposerEpoch,
      leaseId: lease.leaseId,
      minerId: input.minerId,
      nonce: input.nonce,
      hash: input.hash,
      response,
      submittedAt: input.now,
    });
    const frozenResponse = freezeDeep(cloneResponse(response));
    this.#submissions.set(lease.leaseId, Object.freeze({
      jobId: input.jobId,
      proposerEpoch: input.proposerEpoch,
      leaseId: lease.leaseId,
      minerId: input.minerId,
      nonce: input.nonce,
      hash: input.hash,
      response: frozenResponse,
      submittedAt: input.now,
    }));
    this.#jobNonces.set(jobNonceKey, lease.leaseId);
    this.#leases.set(lease.leaseId, Object.freeze({ ...lease, status: "accepted" }));
    return freezeDeep(cloneResponse(frozenResponse));
  }

  getLease(leaseId) {
    this.#assertOpen();
    validateHash(leaseId, "MINING_LEASE_INPUT_INVALID");
    return this.#leases.get(leaseId) ?? null;
  }

  getSubmission(leaseId) {
    this.#assertOpen();
    validateHash(leaseId, "MINING_LEASE_INPUT_INVALID");
    return this.#submissions.get(leaseId) ?? null;
  }

  listSubmissions() {
    this.#assertOpen();
    return Object.freeze([...this.#submissions.values()]);
  }

  leaseUsage(jobId, proposerEpoch) {
    this.#assertOpen();
    validateHash(jobId, "MINING_LEASE_INPUT_INVALID");
    validateInteger(proposerEpoch, 0, Number.MAX_SAFE_INTEGER, "MINING_LEASE_INPUT_INVALID");
    let count = 0;
    let allocated = 0;
    for (const lease of this.#leases.values()) {
      if (lease.jobId === jobId && lease.proposerEpoch === proposerEpoch) {
        count += 1;
        allocated += lease.nonceCount;
      }
    }
    return Object.freeze({ count, allocated });
  }

  get size() {
    return this.#sequence;
  }

  verificationSummary() {
    return storageVerificationSummary("mining-lease-store", this.#sequence, {
      entries: this.#sequence,
      bytes: Buffer.byteLength(this.#stateText ?? "", "utf8"),
    });
  }

  close() {
    if (this.#closed) return;
    let closeError = null;
    try {
      if (this.#lockIdentity && sameFile(lstatSync(this.#lockPath), this.#lockIdentity)) {
        unlinkSync(this.#lockPath);
      }
    } catch (error) {
      closeError ??= error;
    }
    try { closeSync(this.#lockFd); } catch (error) { closeError ??= error; }
    this.#lockFd = null;
    this.#lockIdentity = null;
    this.#closed = true;
    if (closeError) {
      const error = new Error(closeError.message);
      error.code = "MINING_LEASE_STORE_IO_ERROR";
      throw error;
    }
  }
}
