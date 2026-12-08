import { test } from "node:test";
import * as fsSync from "node:fs";
import assert from "node:assert/strict";
import {
  mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DurableFileWitnessPrototype } from "../tools/anti-rollback-witness/durable-file-store.mjs";

const request = (overrides = {}) => ({
  chainId: "snn-durable-witness-test",
  validatorId: "a".repeat(64),
  keyEpoch: 2,
  height: 31,
  round: 1,
  operation: "prevote",
  payloadDigest: "b".repeat(64),
  requestId: "c".repeat(64),
  policyGeneration: 9,
  ...overrides,
});

function fixture(options = {}) {
  const directory = mkdtempSync(join(tmpdir(), "snn-witness-"));
  const filePath = join(directory, "witness.json");
  const store = new DurableFileWitnessPrototype({ filePath, policyGeneration: 9, ...options });
  return {
    directory, filePath, store,
    cleanup: () => rmSync(directory, { recursive: true, force: true }),
  };
}

test("file-backed witness persists reservation across instance restart", () => {
  const f = fixture();
  try {
    f.store.initialize({ createIfMissing: true });
    const first = f.store.reserve(request());
    assert.equal(first.receipt.witnessSequence, 1);
    const restarted = new DurableFileWitnessPrototype({
      filePath: f.filePath, policyGeneration: 9,
    });
    restarted.initialize();
    assert.equal(restarted.reconcile(request()).witnessSequence, 1);
    assert.equal(restarted.snapshotForTest().sequence, 1);
  } finally { f.cleanup(); }
});

test("file-backed witness persists conflicting request evidence before rejecting it", () => {
  const f = fixture();
  try {
    f.store.initialize({ createIfMissing: true });
    f.store.reserve(request());
    assert.throws(() => f.store.reserve(request({
      payloadDigest: "d".repeat(64), requestId: "e".repeat(64),
    })), { code: "WITNESS_SLOT_CONFLICT" });
    const restarted = new DurableFileWitnessPrototype({
      filePath: f.filePath, policyGeneration: 9,
    });
    restarted.initialize();
    assert.equal(restarted.snapshotForTest().conflicts.length, 1);
  } finally { f.cleanup(); }
});

test("missing file is not silently initialized unless explicitly requested", () => {
  const f = fixture();
  try {
    assert.throws(() => f.store.initialize(), { code: "WITNESS_FILE_MISSING" });
    const explicit = new DurableFileWitnessPrototype({
      filePath: f.filePath, policyGeneration: 9,
    });
    explicit.initialize({ createIfMissing: true });
    assert.equal(explicit.snapshotForTest().sequence, 0);
  } finally { f.cleanup(); }
});

test("wrong-generation file fails closed", () => {
  const f = fixture();
  try {
    f.store.initialize({ createIfMissing: true });
    const content = JSON.parse(readFileSync(f.filePath, "utf8"));
    content.snapshot.policyGeneration = 10;
    writeFileSync(f.filePath, JSON.stringify(content));
    const stale = new DurableFileWitnessPrototype({
      filePath: f.filePath, policyGeneration: 9,
    });
    assert.throws(() => stale.initialize(), { code: "WITNESS_POLICY_GENERATION_STALE" });
  } finally { f.cleanup(); }
});

test("failed durable write poisons the instance and blocks later reservations", () => {
  const f = fixture({
    io: {
      openSync: () => { throw new Error("simulated disk failure"); },
      writeSync: () => 0,
      fsyncSync: () => {},
      closeSync: () => {},
      renameSync: () => {},
    },
  });
  try {
    assert.throws(() => f.store.initialize({ createIfMissing: true }), {
      code: "WITNESS_DURABILITY_FAILED",
    });
    assert.throws(() => f.store.reserve(request()), {
      code: "WITNESS_DURABILITY_UNKNOWN",
    });
  } finally { f.cleanup(); }
});

test("file fsync failure leaves prior snapshot intact and poisons current instance", async () => {
  const fs = await import("node:fs");
  let failNextFsync = false;
  const io = {
    openSync: (...args) => fs.openSync(...args),
    writeSync: (...args) => fs.writeSync(...args),
    fsyncSync: (fd) => {
      if (failNextFsync) {
        failNextFsync = false;
        throw new Error("simulated file fsync failure");
      }
      return fs.fsyncSync(fd);
    },
    closeSync: (...args) => fs.closeSync(...args),
    renameSync: (...args) => fs.renameSync(...args),
  };
  const f = fixture({ io });
  try {
    f.store.initialize({ createIfMissing: true });
    failNextFsync = true;
    assert.throws(() => f.store.reserve(request()), {
      code: "WITNESS_DURABILITY_FAILED",
    });
    assert.throws(() => f.store.reserve(request()), {
      code: "WITNESS_DURABILITY_UNKNOWN",
    });
    const restarted = new DurableFileWitnessPrototype({
      filePath: f.filePath, policyGeneration: 9,
    });
    restarted.initialize();
    assert.equal(restarted.snapshotForTest().sequence, 0);
  } finally { f.cleanup(); }
});

test("directory fsync failure after rename is treated as unknown outcome and restart reconciles", async () => {
  const fs = await import("node:fs");
  let fsyncCalls = 0;
  let failDirectorySync = false;
  const io = {
    openSync: (...args) => fs.openSync(...args),
    writeSync: (...args) => fs.writeSync(...args),
    fsyncSync: (fd) => {
      fsyncCalls += 1;
      if (failDirectorySync && fsyncCalls === 2) {
        throw new Error("simulated directory fsync failure");
      }
      return fs.fsyncSync(fd);
    },
    closeSync: (...args) => fs.closeSync(...args),
    renameSync: (...args) => fs.renameSync(...args),
  };
  const f = fixture({ io });
  try {
    f.store.initialize({ createIfMissing: true });
    fsyncCalls = 0;
    failDirectorySync = true;
    assert.throws(() => f.store.reserve(request()), {
      code: "WITNESS_DURABILITY_UNKNOWN",
    });
    assert.throws(() => f.store.reconcile(request()), {
      code: "WITNESS_DURABILITY_UNKNOWN",
    });
    const restarted = new DurableFileWitnessPrototype({
      filePath: f.filePath, policyGeneration: 9,
    });
    restarted.initialize();
    assert.equal(restarted.reconcile(request()).witnessSequence, 1);
  } finally { f.cleanup(); }
});

test("retry after an ambiguous post-rename outcome is idempotent after restart", async () => {
  const fs = await import("node:fs");
  let fsyncCalls = 0;
  let failDirectorySync = false;
  const io = {
    openSync: (...args) => fs.openSync(...args),
    writeSync: (...args) => fs.writeSync(...args),
    fsyncSync: (fd) => {
      fsyncCalls += 1;
      if (failDirectorySync && fsyncCalls === 2) {
        throw new Error("simulated directory fsync failure");
      }
      return fs.fsyncSync(fd);
    },
    closeSync: (...args) => fs.closeSync(...args),
    renameSync: (...args) => fs.renameSync(...args),
  };
  const f = fixture({ io });
  try {
    f.store.initialize({ createIfMissing: true });
    fsyncCalls = 0;
    failDirectorySync = true;
    assert.throws(() => f.store.reserve(request()), {
      code: "WITNESS_DURABILITY_UNKNOWN",
    });

    const restarted = new DurableFileWitnessPrototype({
      filePath: f.filePath, policyGeneration: 9,
    });
    restarted.initialize();
    const retry = restarted.reserve(request());
    assert.equal(retry.outcome, "duplicate");
    assert.equal(retry.receipt.witnessSequence, 1);
    assert.equal(restarted.snapshotForTest().sequence, 1);
  } finally { f.cleanup(); }
});

test("restoring an older local file snapshot remains undetectable by this prototype", () => {
  const f = fixture();
  try {
    f.store.initialize({ createIfMissing: true });
    const oldSnapshot = readFileSync(f.filePath, "utf8");
    f.store.reserve(request());

    // Simulate restoring the witness host's disk/backup image to its older state.
    writeFileSync(f.filePath, oldSnapshot);
    const rolledBack = new DurableFileWitnessPrototype({
      filePath: f.filePath, policyGeneration: 9,
    });
    rolledBack.initialize();
    const conflicting = rolledBack.reserve(request({
      payloadDigest: "f".repeat(64),
      requestId: "9".repeat(64),
    }));
    assert.equal(conflicting.outcome, "reserved");
    assert.equal(rolledBack.snapshotForTest().sequence, 1);
    // Expected limitation: a local file cannot prove that its newer version existed.
  } finally { f.cleanup(); }
});

test("short writes are completed before the snapshot is acknowledged", () => {
  let writeCalls = 0;
  const io = {
    openSync: (...args) => fsSync.openSync(...args),
    writeSync: (fd, buffer, offset, length) => {
      writeCalls += 1;
      return fsSync.writeSync(fd, buffer, offset, Math.max(1, Math.floor(length / 3)));
    },
    fsyncSync: (...args) => fsSync.fsyncSync(...args),
    closeSync: (...args) => fsSync.closeSync(...args),
    renameSync: (...args) => fsSync.renameSync(...args),
  };
  const f = fixture({ io });
  try {
    f.store.initialize({ createIfMissing: true });
    const result = f.store.reserve(request());
    assert.equal(result.receipt.witnessSequence, 1);
    assert.ok(writeCalls > 2);
    const restarted = new DurableFileWitnessPrototype({
      filePath: f.filePath, policyGeneration: 9,
    });
    restarted.initialize();
    assert.equal(restarted.reconcile(request()).witnessSequence, 1);
  } finally { f.cleanup(); }
});

test("rename failure preserves the previous snapshot and poisons current instance", async () => {
  const fs = await import("node:fs");
  let failRename = false;
  const io = {
    openSync: (...args) => fs.openSync(...args),
    writeSync: (...args) => fs.writeSync(...args),
    fsyncSync: (...args) => fs.fsyncSync(...args),
    closeSync: (...args) => fs.closeSync(...args),
    renameSync: (...args) => {
      if (failRename) throw new Error("simulated rename failure");
      return fs.renameSync(...args);
    },
  };
  const f = fixture({ io });
  try {
    f.store.initialize({ createIfMissing: true });
    failRename = true;
    assert.throws(() => f.store.reserve(request()), {
      code: "WITNESS_DURABILITY_FAILED",
    });
    assert.throws(() => f.store.snapshotForTest(), {
      code: "WITNESS_DURABILITY_UNKNOWN",
    });
    const restarted = new DurableFileWitnessPrototype({
      filePath: f.filePath, policyGeneration: 9,
    });
    restarted.initialize();
    assert.equal(restarted.snapshotForTest().sequence, 0);
  } finally { f.cleanup(); }
});

test("file growth between lstat and open is rejected using the opened descriptor size", () => {
  const f = fixture();
  try {
    f.store.initialize({ createIfMissing: true });
    let replaced = false;
    const io = {
      openSync: (path, ...args) => {
        if (path === f.filePath && !replaced) {
          replaced = true;
          writeFileSync(path, "x".repeat(1024 * 1024 + 1));
        }
        return fsSync.openSync(path, ...args);
      },
      readSync: (...args) => fsSync.readSync(...args),
      writeSync: (...args) => fsSync.writeSync(...args),
      fsyncSync: (...args) => fsSync.fsyncSync(...args),
      closeSync: (...args) => fsSync.closeSync(...args),
      renameSync: (...args) => fsSync.renameSync(...args),
    };
    const raced = new DurableFileWitnessPrototype({
      filePath: f.filePath, policyGeneration: 9, io,
    });
    assert.throws(() => raced.initialize(), { code: "WITNESS_FILE_INVALID" });
  } finally { f.cleanup(); }
});

test("bounded descriptor read rejects growth after the opened-file size check", () => {
  const f = fixture();
  try {
    f.store.initialize({ createIfMissing: true });
    let reads = 0;
    const io = {
      openSync: (...args) => fsSync.openSync(...args),
      readSync: (fd, buffer, offset, length, position) => {
        reads += 1;
        if (reads === 1) {
          // Extend the already-open inode after fstat but before its first read.
          writeFileSync(f.filePath, "x".repeat(1024 * 1024 + 1));
        }
        return fsSync.readSync(fd, buffer, offset, length, position);
      },
      writeSync: (...args) => fsSync.writeSync(...args),
      fsyncSync: (...args) => fsSync.fsyncSync(...args),
      closeSync: (...args) => fsSync.closeSync(...args),
      renameSync: (...args) => fsSync.renameSync(...args),
    };
    const raced = new DurableFileWitnessPrototype({
      filePath: f.filePath, policyGeneration: 9, io,
    });
    assert.throws(() => raced.initialize(), { code: "WITNESS_FILE_INVALID" });
    assert.ok(reads > 0);
  } finally { f.cleanup(); }
});

test("symbolic-link witness path is rejected", async () => {
  const fs = await import("node:fs");
  const f = fixture();
  try {
    const target = join(f.directory, "target.json");
    writeFileSync(target, "{}");
    fs.symlinkSync(target, f.filePath);
    assert.throws(() => f.store.initialize(), {
      code: "WITNESS_FILE_INVALID",
    });
  } finally { f.cleanup(); }
});

test("corrupt persisted JSON is rejected without silently creating a new witness", () => {
  const f = fixture();
  try {
    writeFileSync(f.filePath, "{truncated");
    assert.throws(() => f.store.initialize({ createIfMissing: true }), {
      code: "WITNESS_FILE_CORRUPT",
    });
    assert.equal(readFileSync(f.filePath, "utf8"), "{truncated");
  } finally { f.cleanup(); }
});

test("close failure before rename poisons the instance and preserves prior snapshot", async () => {
  const fs = await import("node:fs");
  let failClose = false;
  const io = {
    openSync: (...args) => fs.openSync(...args),
    writeSync: (...args) => fs.writeSync(...args),
    fsyncSync: (...args) => fs.fsyncSync(...args),
    closeSync: (fd) => {
      fs.closeSync(fd);
      if (failClose) throw new Error("simulated close failure");
    },
    renameSync: (...args) => fs.renameSync(...args),
  };
  const f = fixture({ io });
  try {
    f.store.initialize({ createIfMissing: true });
    failClose = true;
    assert.throws(() => f.store.reserve(request()), {
      code: "WITNESS_DURABILITY_FAILED",
    });
    assert.throws(() => f.store.snapshotForTest(), {
      code: "WITNESS_DURABILITY_UNKNOWN",
    });
    const restarted = new DurableFileWitnessPrototype({
      filePath: f.filePath, policyGeneration: 9,
    });
    restarted.initialize();
    assert.equal(restarted.snapshotForTest().sequence, 0);
  } finally { f.cleanup(); }
});
