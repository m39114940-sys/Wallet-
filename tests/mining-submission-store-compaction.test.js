// Compaction of the durable mining submission journal: expired records are dropped by
// rewriting the log into a staged directory and swapping it in, so a full journal can be
// reclaimed without ever accepting a replay of a still-live job.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, renameSync, mkdirSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DurableMiningSubmissionStore } from "../node/mining-submission-store.js";
import { StorageLock } from "../node/storage-lock.js";
import { RecordLog } from "../js/record-log.js";

const id = (n) => n.toString(16).padStart(64, "0");
const NOW = 1_700_000_000_000;

function withDirectory(run) {
  const dir = mkdtempSync(join(tmpdir(), "snn-mining-compact-"));
  try { run(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}
function open(dir) {
  const lock = new StorageLock(dir);
  lock.acquire();
  return { lock, store: new DurableMiningSubmissionStore(dir, { storageLock: lock }) };
}

test("compact drops expired records and keeps live ones, persisting across restart", () => {
  withDirectory((dir) => {
    const { lock, store } = open(dir);
    // 3 expired, 2 live.
    store.consume(id(1), id(101), NOW - 1);
    store.consume(id(2), id(102), NOW - 1_000);
    store.consume(id(3), id(103), NOW);
    store.consume(id(4), id(104), NOW + 1);
    store.consume(id(5), id(105), NOW + 60_000);
    assert.equal(store.size, 5);

    assert.equal(store.compact({ now: NOW }), 3);
    assert.equal(store.size, 2);
    assert.equal(store.has(id(1)), false, "an expired job is no longer remembered");
    assert.equal(store.has(id(4)), true, "a live job is kept");
    assert.equal(store.has(id(5)), true);

    lock.release();
    const { lock: lock2, store: reopened } = open(dir);
    assert.equal(reopened.size, 2, "the compacted journal is what the next start reads");
    assert.equal(reopened.has(id(4)), true);
    // A live job still refuses a second consume after compaction.
    assert.equal(reopened.consume(id(4), id(999), NOW + 1), false);
    lock2.release();
  });
});

test("compact is a no-op when nothing has expired", () => {
  withDirectory((dir) => {
    const { lock, store } = open(dir);
    store.consume(id(1), id(101), NOW + 10_000);
    assert.equal(store.compact({ now: NOW }), 0);
    assert.equal(store.size, 1);
    assert.equal(store.has(id(1)), true);
    lock.release();
  });
});

test("compacting frees capacity so a full journal accepts again", () => {
  withDirectory((dir) => {
    const lock = new StorageLock(dir);
    lock.acquire();
    const store = new DurableMiningSubmissionStore(dir, { storageLock: lock, maxEntries: 2 });
    store.consume(id(1), id(101), NOW + 1_000);
    store.consume(id(2), id(102), NOW - 1);
    assert.throws(() => store.consume(id(3), id(103), NOW + 1_000), { code: "MINING_STORE_FULL" });
    assert.equal(store.compact({ now: NOW }), 1);
    assert.equal(store.consume(id(3), id(103), NOW + 1_000), true, "space was reclaimed");
    assert.equal(store.size, 2);
    lock.release();
  });
});

test("an interrupted swap is completed on the next start, not lost", () => {
  withDirectory((dir) => {
    const { lock, store } = open(dir);
    store.consume(id(1), id(101), NOW - 1);
    store.consume(id(2), id(102), NOW + 60_000);
    lock.release();

    // Simulate a crash after the live directory was renamed to .old but before the staged
    // directory was promoted: the staged copy (marked complete) is the newer state.
    const live = join(dir, "mining-submissions");
    const old = join(dir, "mining-submissions.old");
    const stage = join(dir, "mining-submissions.compact");
    renameSync(live, old);
    // Build the staged journal: only the live record, exactly as compact() would.
    mkdirSync(stage, { recursive: true });
    const staged = new RecordLog(stage);
    staged.append({ version: 1, jobId: id(2), submissionId: id(102), expiresAt: NOW + 60_000 });
    writeFileSync(join(stage, "compacted"), "1\n", { flag: "wx", mode: 0o600 });

    // The next start promotes the complete staged journal and cleans up the leftovers.
    const { lock: lock2, store: reopened } = open(dir);
    assert.equal(reopened.size, 1, "the complete staged journal is promoted, not the old one");
    assert.equal(reopened.has(id(2)), true);
    assert.equal(reopened.has(id(1)), false);
    assert.equal(existsSync(old), false, "the old directory is removed after recovery");
    assert.equal(existsSync(stage), false, "the staged directory is gone after it was promoted");
    assert.equal(existsSync(join(live, "compacted")), false, "the marker does not survive in the live log");
    lock2.release();
  });
});

test("an incomplete staged directory is discarded and the old journal kept", () => {
  withDirectory((dir) => {
    const { lock, store } = open(dir);
    store.consume(id(1), id(101), NOW + 60_000);
    lock.release();

    // A crash during staging leaves an unmarked directory and the live journal intact.
    const stage = join(dir, "mining-submissions.compact");
    mkdirSync(stage, { recursive: true });
    writeFileSync(join(stage, "seg-000001.log"), "{broken\n");

    const { lock: lock2, store: reopened } = open(dir);
    assert.equal(reopened.size, 1, "the live journal is still what is read");
    assert.equal(reopened.has(id(1)), true);
    assert.equal(existsSync(stage), false, "the incomplete stage is discarded");
    lock2.release();
  });
});

test("a backwards clock step is refused and cannot reopen a consumed record", () => {
  withDirectory((dir) => {
    const { lock, store } = open(dir);
    store.consume(id(1), id(101), NOW - 1); // expired at NOW
    store.consume(id(2), id(102), NOW + 60_000);
    assert.equal(store.compact({ now: NOW }), 1);
    assert.equal(store.size, 1);
    lock.release();

    // Restart with a clock that has gone backwards: compaction must refuse rather than delete on it.
    const { lock: lock2, store: reopened } = open(dir);
    assert.throws(() => reopened.compact({ now: NOW - 1_000 }), { code: "MINING_COMPACTION_CLOCK_ROLLBACK" });
    assert.equal(reopened.size, 1, "nothing was dropped on the rolled-back clock");
    assert.equal(reopened.has(id(2)), true);
    // The guard is persisted: a clock equal to or later than the last compaction is accepted.
    assert.equal(reopened.compact({ now: NOW }), 0);
    lock2.release();
  });
});
