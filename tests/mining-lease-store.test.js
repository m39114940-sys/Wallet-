import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DurableMiningLeaseStore } from "../node/mining-lease-store.js";

const JOB = "a".repeat(64);
const MINER = "b".repeat(64);
const hash = (value) => value.toString(16).padStart(64, "0");

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "snn-mining-lease-"));
  return {
    directory,
    path: join(directory, "leases.jsonl"),
    cleanup: () => rmSync(directory, { recursive: true, force: true }),
  };
}

function leaseInput(overrides = {}) {
  return {
    jobId: JOB,
    proposerEpoch: 3,
    minerId: MINER,
    requestId: hash(1),
    nonceCount: 4,
    expiresAt: 5000,
    now: 1000,
    ...overrides,
  };
}

test("allocates disjoint nonce ranges and serializes concurrent lease requests", { skip: process.platform === "win32" }, async () => {
  const f = fixture();
  const store = new DurableMiningLeaseStore(f.path);
  try {
    const leases = await Promise.all(Array.from({ length: 5 }, (_, index) => Promise.resolve()
      .then(() => store.allocateLease(leaseInput({ requestId: hash(index + 1), nonceCount: 10 })))));
    const ordered = [...leases].sort((a, b) => a.nonceStart - b.nonceStart);
    assert.deepEqual(ordered.map((lease) => lease.nonceStart), [0, 10, 20, 30, 40]);
    assert.equal(ordered.every((lease) => lease.nonceCount === 10 && lease.status === "active"), true);
    for (let index = 1; index < ordered.length; index += 1) {
      assert.ok(ordered[index - 1].nonceStart + ordered[index - 1].nonceCount <= ordered[index].nonceStart);
    }
  } finally {
    store.close();
    f.cleanup();
  }
});

test("duplicate requests return the same lease and conflicting parameters fail closed", { skip: process.platform === "win32" }, () => {
  const f = fixture();
  const store = new DurableMiningLeaseStore(f.path);
  try {
    const first = store.allocateLease(leaseInput());
    const retry = store.allocateLease(leaseInput());
    assert.deepEqual(retry, first);
    assert.equal(store.size, 1);
    assert.throws(() => store.allocateLease(leaseInput({ nonceCount: 5 })),
      /MINING_LEASE_REQUEST_CONFLICT/);
    assert.throws(() => store.allocateLease(leaseInput({ expiresAt: 6000 })),
      /MINING_LEASE_REQUEST_CONFLICT/);
    assert.equal(store.size, 1);
  } finally {
    store.close();
    f.cleanup();
  }
});

test("restart restores leases and nonce cursors, and the writer lock blocks a second store", { skip: process.platform === "win32" }, () => {
  const f = fixture();
  try {
    let store = new DurableMiningLeaseStore(f.path);
    const first = store.allocateLease(leaseInput({ requestId: hash(1), nonceCount: 5 }));
    assert.throws(() => new DurableMiningLeaseStore(f.path), /MINING_LEASE_STORE_LOCKED/);
    store.close();
    store = new DurableMiningLeaseStore(f.path);
    assert.deepEqual(store.getLease(first.leaseId), first);
    assert.deepEqual(store.allocateLease(leaseInput({ requestId: hash(1), nonceCount: 5 })), first);
    const second = store.allocateLease(leaseInput({ requestId: hash(2), nonceCount: 7 }));
    assert.equal(second.nonceStart, 5);
    assert.equal(store.size, 2);
    store.close();
  } finally {
    f.cleanup();
  }
});

test("exact submission retry returns the same response after restart and conflicts fail closed", { skip: process.platform === "win32" }, () => {
  const f = fixture();
  try {
    let store = new DurableMiningLeaseStore(f.path);
    const lease = store.allocateLease(leaseInput());
    const response = { accepted: true, leaseId: lease.leaseId, reward: 0 };
    const first = store.acceptSubmission({
      jobId: JOB, proposerEpoch: 3, leaseId: lease.leaseId, minerId: MINER,
      nonce: 2, hash: hash(99), response, now: 1100,
    });
    assert.equal(first.accepted, true);
    assert.equal(Object.isFrozen(first), true);
    assert.equal(store.getLease(lease.leaseId).status, "accepted");
    assert.deepEqual(store.acceptSubmission({
      jobId: JOB, proposerEpoch: 3, leaseId: lease.leaseId, minerId: MINER,
      nonce: 2, hash: hash(99), response: { accepted: false }, now: 1200,
    }), first);
    assert.throws(() => store.acceptSubmission({
      jobId: JOB, proposerEpoch: 3, leaseId: lease.leaseId, minerId: MINER,
      nonce: 3, hash: hash(99), response, now: 1200,
    }), /MINING_SUBMISSION_CONFLICT/);
    assert.throws(() => store.acceptSubmission({
      jobId: JOB, proposerEpoch: 3, leaseId: lease.leaseId, minerId: MINER,
      nonce: 2, hash: hash(100), response, now: 1200,
    }), /MINING_SUBMISSION_CONFLICT/);
    store.close();

    store = new DurableMiningLeaseStore(f.path);
    assert.equal(store.getLease(lease.leaseId).status, "accepted");
    assert.deepEqual(store.acceptSubmission({
      jobId: JOB, proposerEpoch: 3, leaseId: lease.leaseId, minerId: MINER,
      nonce: 2, hash: hash(99), response: { accepted: false }, now: 9000,
    }), first);
    store.close();
  } finally {
    f.cleanup();
  }
});

test("new submissions reject expired leases, foreign scope and out-of-range nonces", { skip: process.platform === "win32" }, () => {
  const f = fixture();
  const store = new DurableMiningLeaseStore(f.path);
  try {
    const lease = store.allocateLease(leaseInput());
    const base = {
      jobId: JOB, proposerEpoch: 3, leaseId: lease.leaseId, minerId: MINER,
      nonce: 0, hash: hash(7), response: { accepted: true }, now: 1100,
    };
    assert.throws(() => store.acceptSubmission({ ...base, minerId: hash(123) }),
      /MINING_LEASE_UNKNOWN/);
    assert.throws(() => store.acceptSubmission({ ...base, proposerEpoch: 4 }),
      /MINING_LEASE_UNKNOWN/);
    assert.throws(() => store.acceptSubmission({ ...base, nonce: 4 }),
      /MINING_SUBMISSION_NONCE_OUT_OF_RANGE/);
    assert.throws(() => store.acceptSubmission({ ...base, now: 5000 }),
      /MINING_LEASE_EXPIRED/);
    assert.equal(store.getLease(lease.leaseId).status, "active");
    assert.equal(store.size, 1);
  } finally {
    store.close();
    f.cleanup();
  }
});

test("rejects accessor-backed input and malformed responses without invoking getters", { skip: process.platform === "win32" }, () => {
  const f = fixture();
  const store = new DurableMiningLeaseStore(f.path);
  try {
    let invoked = false;
    const hostileRequest = leaseInput();
    Object.defineProperty(hostileRequest, "nonceCount", {
      enumerable: true,
      get() { invoked = true; throw new Error("getter executed"); },
    });
    assert.throws(() => store.allocateLease(hostileRequest), /MINING_LEASE_INPUT_INVALID/);
    assert.equal(invoked, false);
    const lease = store.allocateLease(leaseInput());
    const hostileResponse = {};
    Object.defineProperty(hostileResponse, "accepted", {
      enumerable: true,
      get() { invoked = true; throw new Error("getter executed"); },
    });
    assert.throws(() => store.acceptSubmission({
      jobId: JOB, proposerEpoch: 3, leaseId: lease.leaseId, minerId: MINER,
      nonce: 0, hash: hash(7), response: hostileResponse, now: 1100,
    }), /MINING_LEASE_RESPONSE_INVALID/);
    assert.equal(invoked, false);
    assert.throws(() => store.acceptSubmission({
      jobId: JOB, proposerEpoch: 3, leaseId: lease.leaseId, minerId: MINER,
      nonce: 0, hash: hash(7), response: { accepted: true, nested: { bad: undefined } }, now: 1100,
    }), /MINING_LEASE_RESPONSE_INVALID/);
  } finally {
    store.close();
    f.cleanup();
  }
});

test("fails closed on partial tail, altered record, unsafe path and capacity exhaustion", { skip: process.platform === "win32" }, () => {
  const f = fixture();
  try {
    const store = new DurableMiningLeaseStore(f.path);
    store.allocateLease(leaseInput({ requestId: hash(50) }));
    store.close();
    if (process.platform !== "win32") assert.equal(statSync(f.path).mode & 0o777, 0o600); // Windows has no POSIX mode bits
    const original = readFileSync(f.path, "utf8");

    writeFileSync(f.path, original + "{partial");
    assert.throws(() => new DurableMiningLeaseStore(f.path), /MINING_LEASE_LEDGER_PARTIAL_TAIL/);
    writeFileSync(f.path, original.replace('"nonceCount":4', '"nonceCount":5'));
    assert.throws(() => new DurableMiningLeaseStore(f.path), /MINING_LEASE_LEDGER_CORRUPT/);
    writeFileSync(f.path, original);

    const linkPath = join(f.directory, "lease-link.jsonl");
    symlinkSync(f.path, linkPath);
    assert.throws(() => new DurableMiningLeaseStore(linkPath), /MINING_LEASE_STORE_IO_ERROR/);

    const full = new DurableMiningLeaseStore(f.path, { maxRecords: 1 });
    assert.throws(() => full.allocateLease(leaseInput({ requestId: hash(51) })),
      /MINING_LEASE_STORE_FULL/);
    full.close();
    const reopened = new DurableMiningLeaseStore(f.path, { maxRecords: 1 });
    assert.throws(() => reopened.allocateLease(leaseInput({ requestId: hash(52) })),
      /MINING_LEASE_STORE_FULL/);
    reopened.close();
  } finally {
    f.cleanup();
  }
});

test("an uncertain fsync poisons the writer and leaves the previous good state for restart", { skip: process.platform === "win32" }, () => {
  const f = fixture();
  const fs = createRequire(import.meta.url)("node:fs");
  let store;
  try {
    store = new DurableMiningLeaseStore(f.path);
    const originalFsync = fs.fsyncSync;
    fs.fsyncSync = () => { throw new Error("simulated fsync failure"); };
    syncBuiltinESMExports();
    try {
      assert.throws(() => store.allocateLease(leaseInput({ requestId: hash(70) })),
        /simulated fsync failure/);
    } finally {
      fs.fsyncSync = originalFsync;
      syncBuiltinESMExports();
    }
    assert.throws(() => store.allocateLease(leaseInput({ requestId: hash(71) })),
      /MINING_LEASE_STORE_POISONED/);
    store.close();
    const reopened = new DurableMiningLeaseStore(f.path);
    assert.equal(reopened.size, 0);
    assert.equal(reopened.allocateLease(leaseInput({ requestId: hash(70), nonceCount: 4 })).nonceStart, 0);
    assert.equal(reopened.allocateLease(leaseInput({ requestId: hash(72), nonceCount: 4 })).nonceStart, 4);
    reopened.close();
  } finally {
    if (store) store.close();
    f.cleanup();
  }
});
