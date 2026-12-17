// Durable, node-local replay barrier for externally submitted mining solutions.
// The RecordLog hash chain detects edits/reordering and fsyncs each accepted record.
// A single ChainNode StorageLock must own the containing data directory; this is not
// a cross-replica consensus service. Capacity exhaustion fails closed.
//
// Compaction: the log is append-only, so without compaction an entry that has expired can never
// leave it and the journal would eventually hit its capacity and stop mining acceptance forever.
// compact() rewrites the journal with only the entries that have not expired, into a staged
// directory, and swaps it in with two renames. An expired job is already refused by the job
// contract (MINING_JOB_EXPIRED) before the submission store is consulted, so dropping an
// expired record cannot enable a replay.
import { RecordLog } from "../js/record-log.js";
import { join, resolve } from "node:path";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";

const HASH = /^[0-9a-f]{64}$/;
export const MAX_DURABLE_MINING_SUBMISSIONS = 100_000;
const LOG_DIR = "mining-submissions";
const STAGE_DIR = "mining-submissions.compact";
const OLD_DIR = "mining-submissions.old";
const COMPLETE_MARKER = "compacted";
// Highest wall-clock time a compaction has acted on. Persisted so that after a restart or a
// backwards clock step we can tell that `now` went backwards and refuse to delete records on it.
const CLOCK_FILE = "mining-compaction-clock";

function invalid(message) {
  const error = new Error(message);
  error.code = "MINING_STORE_INVALID";
  throw error;
}

function syncDirectory(path) {
  if (process.platform === "win32") return;
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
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
    this.logDir = join(this.dataDirectory, LOG_DIR);
    this.assertLockHeld();
    this.#recoverInterruptedCompaction();
    this.log = new RecordLog(this.logDir);
    if (this.log.length > this.maxEntries) {
      const error = new Error("Durable mining replay journal exceeds configured capacity.");
      error.code = "MINING_STORE_FULL";
      throw error;
    }
    // Highest wall-clock time any compaction has acted on (0 if none has persisted one yet).
    // A `now` below this is a backwards clock step, and deleting records on it could reopen a
    // replay window, so compact() refuses instead.
    this.compactedThrough = this.#readCompactionClock();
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

  // The persisted compaction clock: the highest `now` a completed compaction has acted on.
  #readCompactionClock() {
    const path = join(this.dataDirectory, CLOCK_FILE);
    if (!existsSync(path)) return 0;
    const raw = readFileSync(path, "utf8").trim();
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 0) {
      invalid("Mining compaction clock file is invalid.");
    }
    return value;
  }

  #writeCompactionClock(value) {
    const path = join(this.dataDirectory, CLOCK_FILE);
    const fd = openSync(path, "w", 0o600);
    try {
      writeFileSync(fd, `${value}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    syncDirectory(this.dataDirectory);
  }

  // A compaction swap is two renames: live → old, staged → live. If the process stops between
  // them, a staged journal marked complete is the newer state and is promoted; otherwise the old
  // directory is the only complete copy and is restored. Leftovers of a finished swap are removed.
  #recoverInterruptedCompaction() {
    const stage = join(this.dataDirectory, STAGE_DIR);
    const old = join(this.dataDirectory, OLD_DIR);
    if (!existsSync(this.logDir)) {
      if (existsSync(join(stage, COMPLETE_MARKER))) {
        renameSync(stage, this.logDir);
      } else if (existsSync(old)) {
        renameSync(old, this.logDir);
      }
      syncDirectory(this.dataDirectory);
    }
    rmSync(stage, { recursive: true, force: true });
    rmSync(old, { recursive: true, force: true });
    rmSync(join(this.logDir, COMPLETE_MARKER), { force: true });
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
      // Capacity exhaustion stays fail-closed. Space is reclaimed only by an explicit compact()
      // (run by the operator or on a schedule), never implicitly inside an acceptance path.
      const error = new Error("Durable mining replay journal is full; mining acceptance is paused.");
      error.code = "MINING_STORE_FULL";
      throw error;
    }
    this.log.append({ version: 1, jobId, submissionId, expiresAt });
    this.entries.set(jobId, Object.freeze({ submissionId, expiresAt }));
    return true;
  }

  // Drops every record whose expiresAt is at or before `now` (the same boundary the job contract
  // uses to refuse a job as expired), by rewriting the journal into a staged directory and
  // swapping it in. Returns the number of records removed. With nothing to remove it does no I/O.
  compact({ now = Date.now() } = {}) {
    this.assertLockHeld();
    if (!Number.isSafeInteger(now) || now < 0) invalid("Compaction time is invalid.");
    // A clock step backwards must not reopen a consumed record: refuse to delete on a time
    // earlier than one a previous compaction already acted on.
    if (now < this.compactedThrough) {
      const error = new Error("Compaction refused: the node clock is earlier than a compaction already applied.");
      error.code = "MINING_COMPACTION_CLOCK_ROLLBACK";
      throw error;
    }
    const survivors = [];
    for (const pair of this.entries) {
      if (pair[1].expiresAt > now) survivors.push(pair);
    }
    const removed = this.entries.size - survivors.length;
    if (removed === 0) return 0;

    const stage = join(this.dataDirectory, STAGE_DIR);
    const old = join(this.dataDirectory, OLD_DIR);
    rmSync(stage, { recursive: true, force: true });
    mkdirSync(stage, { mode: 0o700 });
    try {
      const staged = new RecordLog(stage);
      for (const [jobId, entry] of survivors) {
        staged.append({
          version: 1,
          jobId,
          submissionId: entry.submissionId,
          expiresAt: entry.expiresAt,
        });
      }
      // The marker is written and flushed only after every record is durable, so an interrupted
      // stage can never be mistaken for a complete one.
      writeFileSync(join(stage, COMPLETE_MARKER), "1\n", { flag: "wx", mode: 0o600 });
      syncDirectory(stage);
    } catch (err) {
      rmSync(stage, { recursive: true, force: true });
      throw err;
    }
    rmSync(old, { recursive: true, force: true });
    renameSync(this.logDir, old);
    renameSync(stage, this.logDir);
    syncDirectory(this.dataDirectory);
    rmSync(old, { recursive: true, force: true });
    syncDirectory(this.dataDirectory);
    this.log = new RecordLog(this.logDir);
    rmSync(join(this.logDir, COMPLETE_MARKER), { force: true });
    this.entries = new Map(survivors);
    // Persist the high-water mark only after the swap is durable, so a failed compaction can
    // never raise the bar a later one is measured against.
    this.#writeCompactionClock(now);
    this.compactedThrough = now;
    return removed;
  }

  get size() {
    this.assertLockHeld();
    return this.entries.size;
  }
}
