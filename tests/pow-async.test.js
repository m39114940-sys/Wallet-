import { test } from "node:test";
import assert from "node:assert/strict";
import { mine, mineAsync } from "../chain/pow.js";
import { blockHashOf, buildBlock, checkBlockWork, expectedTarget, withWorkAsync } from "../chain/core.js";

const header = {
  chainId: "snn-mining-async-test",
  height: 1,
  parentHash: "11".repeat(32),
  merkleRoot: "22".repeat(32),
  timestamp: 1_700_000_000,
  target: 1n << 250n,
  nonce: 0,
};

test("cooperative miner returns the same deterministic first solution as the synchronous reference", async () => {
  const expected = mine(header, 100_000);
  const actual = await mineAsync(header, { maxAttempts: 100_000, chunkSize: 7 });
  assert.deepEqual(actual, expected);
});

test("cooperative miner yields between bounded CPU chunks", async () => {
  let timerRan = false;
  const timer = new Promise((resolve) => setImmediate(() => {
    timerRan = true;
    resolve();
  }));
  await assert.rejects(
    mineAsync({ ...header, target: 1n }, { maxAttempts: 20_000, chunkSize: 128 }),
    { code: "POW_NOT_FOUND" },
  );
  await timer;
  assert.equal(timerRan, true);
});

test("cooperative miner observes cancellation between chunks", async () => {
  const controller = new AbortController();
  setImmediate(() => controller.abort());
  await assert.rejects(
    mineAsync({ ...header, target: 1n }, {
      maxAttempts: 100,
      chunkSize: 1,
      signal: controller.signal,
    }),
    { code: "POW_ABORTED" },
  );
});

test("cooperative miner rejects unsafe search bounds and malformed targets", async () => {
  await assert.rejects(mineAsync(header, { maxAttempts: 0 }), { code: "POW_BAD_LIMIT" });
  await assert.rejects(mineAsync(header, { startNonce: Number.MAX_SAFE_INTEGER, maxAttempts: 2 }), { code: "POW_BAD_LIMIT" });
  await assert.rejects(mineAsync({ ...header, target: 0n }), { code: "POW_BAD_TARGET" });
  await assert.rejects(mineAsync(header, { chunkSize: 0 }), { code: "POW_BAD_LIMIT" });
});

test("cooperative miner rejects an already-aborted signal before hashing", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(mineAsync(header, { signal: controller.signal }), { code: "POW_ABORTED" });
});

test("async block sealing produces a canonical block that independent validation accepts", async () => {
  const config = {
    chainId: "snn-async-sealing-test",
    powTarget: (1n << 250n).toString(16),
    powRetargetWindow: 0,
  };
  const parent = {
    height: 0,
    timestamp: 1_700_000_000_000,
    hash: "00".repeat(32),
  };
  const candidate = buildBlock({
    height: 1,
    timestamp: parent.timestamp + 1_000,
    prevHash: parent.hash,
    txs: [],
    evidence: [],
  });
  const sealed = await withWorkAsync(candidate, config, parent, [], { maxAttempts: 100_000, chunkSize: 16 });
  assert.equal(sealed.hash, blockHashOf(sealed));
  assert.equal(checkBlockWork(sealed, config, parent, []), undefined);
});

test("retarget derives its input only from the ancestor window", () => {
  const target = 1n << 250n;
  const config = {
    chainId: "snn-retarget-history-test",
    powTarget: target.toString(16),
    powRetargetWindow: 2,
    powBlockTimeMs: 1_000,
  };
  const genesis = { height: 0, timestamp: 1_700_000_000_000 };
  const parent = {
    height: 1,
    timestamp: 1_700_000_001_000,
    work: { target: target.toString(16) },
  };
  assert.equal(expectedTarget(config, parent, [genesis, parent], 2), target / 2n);
  assert.throws(() => expectedTarget(config, parent, [], 2), { code: "BAD_HISTORY" });
});


test("parallel nonce lanes are deterministic and never return the same nonce", async () => {
  const workerCount = 8;
  const results = await Promise.all(Array.from({ length: workerCount }, (_, workerId) =>
    mineAsync(header, {
      startNonce: workerId,
      nonceStride: workerCount,
      maxAttempts: 10_000,
      chunkSize: 11,
    }),
  ));
  const nonces = results.map(result => result.nonce);
  assert.equal(new Set(nonces).size, workerCount);
  for (let workerId = 0; workerId < workerCount; workerId += 1) {
    assert.equal(nonces[workerId] % workerCount, workerId);
    assert.ok(nonces[workerId] >= workerId);
  }
});

test("nonce lane rejects invalid strides and arithmetic overflow before hashing", async () => {
  await assert.rejects(mineAsync(header, { nonceStride: 0 }), { code: "POW_BAD_LIMIT" });
  await assert.rejects(mineAsync(header, { nonceStride: 1.5 }), { code: "POW_BAD_LIMIT" });
  await assert.rejects(mineAsync(header, {
    startNonce: Number.MAX_SAFE_INTEGER - 2,
    nonceStride: 2,
    maxAttempts: 3,
  }), { code: "POW_BAD_LIMIT" });
});
