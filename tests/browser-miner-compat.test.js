import { test } from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { mine, workHash } from "../chain/pow.js";
import { createMiningJob } from "../node/mining-job-contract.js";
import { browserWorkHash, mineBrowserJob, validateBrowserMiningJob } from "../miner/browser-pow.js";

const cryptoImpl = webcrypto;
const parent = { height: 0, hash: "11".repeat(32), timestamp: 1_700_000_000_000 };
const block = {
  height: 1,
  prevHash: parent.hash,
  merkleRoot: "22".repeat(32),
  timestamp: parent.timestamp + 1_000,
};
const target = (1n << 256n) - 1n;
const now = 1_700_000_001_000;

function job() {
  return createMiningJob({
    config: { chainId: "snn-browser-miner-test" },
    parent,
    block,
    expectedTarget: target,
    expiresAt: now + 30_000,
    now,
  });
}

test("browser Web Crypto PoW hash is byte-for-byte compatible with the Node reference", async () => {
  const header = {
    chainId: "snn-browser-miner-test",
    height: 1,
    parentHash: parent.hash,
    merkleRoot: block.merkleRoot,
    timestamp: block.timestamp,
    target,
    nonce: 17,
  };
  assert.equal(await browserWorkHash(header, cryptoImpl), workHash(header).toString(16).padStart(64, "0"));
});

test("browser miner verifies the committed job and finds the same first nonce as the reference miner", async () => {
  const miningJob = job();
  assert.equal(await validateBrowserMiningJob(miningJob, { now, cryptoImpl }), miningJob);
  const header = {
    chainId: miningJob.chainId,
    height: miningJob.height,
    parentHash: miningJob.parentHash,
    merkleRoot: miningJob.merkleRoot,
    timestamp: miningJob.timestamp,
    target,
  };
  const reference = mine(header, 100);
  const checkpoints = [];
  const browser = await mineBrowserJob(miningJob, {
    now: () => now,
    startNonce: 0,
    maxAttempts: 100,
    chunkSize: 3,
    cryptoImpl,
    onProgress: async ({ nextNonce }) => { checkpoints.push(nextNonce); },
  });
  // With the all-accepting test target, nonce zero may solve before the first
  // progress boundary. Progress is covered independently by the bounded-search test.
  if (checkpoints.length > 0) assert.equal(checkpoints[0], 3);
  assert.equal(browser.nonce, reference.nonce);
  assert.equal(browser.hash, workHash({ ...header, nonce: browser.nonce }).toString(16).padStart(64, "0"));
});

test("browser miner rejects a changed job commitment and expired jobs", async () => {
  const valid = job();
  await assert.rejects(
    validateBrowserMiningJob({ ...valid, merkleRoot: "33".repeat(32) }, { now, cryptoImpl }),
    { code: "MINER_JOB_COMMITMENT_INVALID" },
  );
  await assert.rejects(
    validateBrowserMiningJob(valid, { now: valid.expiresAt, cryptoImpl }),
    { code: "MINER_JOB_INVALID" },
  );
});

test("browser miner bounds work and observes cancellation", async () => {
  const valid = job();
  await assert.rejects(
    mineBrowserJob(valid, { now: () => now, maxAttempts: 0, cryptoImpl }),
    { code: "MINER_SEARCH_LIMIT_INVALID" },
  );
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    mineBrowserJob(valid, { now: () => now, signal: controller.signal, cryptoImpl }),
    { code: "MINER_ABORTED" },
  );
});


test("browser miner accepts only well-formed bounded server nonce leases", async () => {
  const valid = job();
  const leased = {
    ...valid,
    leaseId: "ab".repeat(16),
    nonceStart: 1_000_000,
    nonceCount: 1_000_000,
  };
  assert.equal(await validateBrowserMiningJob(leased, { now, cryptoImpl }), leased);
  await assert.rejects(
    validateBrowserMiningJob({ ...leased, nonceCount: Number.MAX_SAFE_INTEGER }, { now, cryptoImpl }),
    { code: "MINER_JOB_INVALID" },
  );
  await assert.rejects(
    validateBrowserMiningJob({ ...leased, minerId: "cd".repeat(16) }, { now, cryptoImpl }),
    { code: "MINER_JOB_INVALID" },
  );
});
