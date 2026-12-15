// Durable, node-local replay barrier for externally submitted mining solutions.
// The RecordLog hash chain detects edits/reordering and fsyncs each accepted record.
// A single ChainNode StorageLock must own the containing data directory; this is not
// a cross-replica consensus service. Capacity exhaustion fails closed.
import { RecordLog } from "../js/record-log.js";
import { join, resolve } from "node:path";

const HASH = /^[0-9a-f]{64}$/;
export const MAX_DURABLE_MINING_SUBMISSIONS = 100_000;

function invalid(message) {
  const error = new Error(message);
  error.code = "MINING_STORE_INVALID";
  throw error;
}

export class DurableMiningSubmissionStore {
  constructor(dataDirectory, { maxEntries = MAX_DURABLE_MINING_SUBMISSIONS, storageLock } = {}) {
    if (typeof dataDirectory !== "string" || dataDirectory.length === 0 ||
        !Number.isSafeInteger(maxEntries) || maxEntries < 1 ||
        maxEntries > MAX_DURABLE_MINING_SUBMISSIONS) {
      invalid("Durable mining store configuration is invalid.");
    }
    if (storageLock === null || typeof storageLock !== "object" ||
        typeof storageLock.token !== "string" || storageLock.token.length === 0 ||
        typeof storageLock.dataDirectory !== "string" ||
        typeof storageLock.assertHeld !== "function" ||
        resolve(dataDirectory) !== resolve(storageLock.dataDirectory)) {
      invalid("Durable mining store requires the active exclusive node storage lock.");
    }
    this.maxEntries = maxEntries;
    this.dataDirectory = resolve(dataDirectory);
    this.storageLock = storageLock;
    this.assertLockHeld();
    this.log = new RecordLog(join(dataDirectory, "mining-submissions"));
    if (this.log.length > this.maxEntries) {
      const error = new Error("Durable mining replay journal exceeds configured capacity.");
      error.code = "MINING_STORE_FULL";
      throw error;
    }
    this.entries = new Map();
    for (const record of this.log.readAll()) {
      if (record === null || typeof record !== "object" || Array.isArray(record) ||
          Object.keys(record).length !== 4 || record.version !== 1 ||
          typeof record.jobId !== "string" || !HASH.test(record.jobId) ||
          typeof record.submissionId !== "string" || !HASH.test(record.submissionId) ||
          !Number.isSafeInteger(record.expiresAt) || record.expiresAt < 1 ||
          this.entries.has(record.jobId)) {
        invalid("Durable mining replay journal contains an invalid or duplicate record.");
      }
      this.entries.set(record.jobId, Object.freeze({
        submissionId: record.submissionId,
        expiresAt: record.expiresAt,
      }));
    }
    if (this.entries.size > this.maxEntries) {
      const error = new Error("Durable mining replay journal exceeds configured capacity.");
      error.code = "MINING_STORE_FULL";
      throw error;
    }
  }

  assertLockHeld() {
    if (typeof this.storageLock?.token !== "string" || this.storageLock.token.length === 0 ||
        typeof this.storageLock.dataDirectory !== "string" ||
        typeof this.storageLock.assertHeld !== "function" ||
        resolve(this.storageLock.dataDirectory) !== this.dataDirectory) {
      invalid("Exclusive node storage lock is no longer held.");
    }
    try {
      this.storageLock.assertHeld();
    } catch {
      invalid("Exclusive node storage lock is no longer held.");
    }
  }

  has(jobId) {
    this.assertLockHeld();
    if (typeof jobId !== "string" || !HASH.test(jobId)) invalid("Mining job ID is invalid.");
    return this.entries.has(jobId);
  }

  // Returns false for an already-consumed job. The durable append happens before
  // the in-memory index changes, so a failed fsync never reports acceptance.
  consume(jobId, submissionId, expiresAt) {
    this.assertLockHeld();
    if (typeof jobId !== "string" || !HASH.test(jobId) ||
        typeof submissionId !== "string" || !HASH.test(submissionId) ||
        !Number.isSafeInteger(expiresAt) || expiresAt < 1) {
      invalid("Mining submission replay record is invalid.");
    }
    if (this.entries.has(jobId)) return false;
    if (this.entries.size >= this.maxEntries) {
      const error = new Error("Durable mining replay journal is full; mining acceptance is paused.");
      error.code = "MINING_STORE_FULL";
      throw error;
    }
    this.log.append({ version: 1, jobId, submissionId, expiresAt });
    this.entries.set(jobId, Object.freeze({ submissionId, expiresAt }));
    return true;
  }

  get size() {
    this.assertLockHeld();
    return this.entries.size;
  }
}
