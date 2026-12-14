import { test } from "node:test";
import assert from "node:assert/strict";
import { mine, mineAsync } from "../chain/pow.js";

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
    mineAsync({ ...header, target: 1n }, { maxAttempts: 20_000, chunkSize: 1 }),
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
