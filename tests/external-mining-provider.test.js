import { test } from "node:test";
import assert from "node:assert/strict";
import { buildBlock } from "../chain/core.js";
import { mine, workHash } from "../chain/pow.js";
import { MiningJobRegistry } from "../node/mining-job-contract.js";
import {
  mineCandidateWithProvider,
} from "../node/external-mining-provider.js";

const target = 1n << 250n;
const config = {
  chainId: "snn-external-provider-test",
  rules: "hybrid-v1",
  powTarget: target.toString(16),
  powRetargetWindow: 0,
};
const parent = {
  height: 4,
  hash: "ab".repeat(32),
  timestamp: 1_700_000_000_000,
};

function candidate() {
  return buildBlock({
    height: parent.height + 1,
    timestamp: parent.timestamp + 1_000,
    prevHash: parent.hash,
    txs: [],
    evidence: [],
  });
}

function solve(job) {
  return mine({
    chainId: job.chainId,
    height: job.height,
    parentHash: job.parentHash,
    merkleRoot: job.merkleRoot,
    timestamp: job.timestamp,
    target: BigInt("0x" + job.target),
  });
}

test("external provider returns only a nonce; proposer attaches verified work to its candidate", async () => {
  const block = candidate();
  const registry = new MiningJobRegistry();
  let seenJob;
  const completed = await mineCandidateWithProvider({
    provider: async (job) => {
      seenJob = job;
      const result = solve(job);
      return { nonce: result.nonce };
    },
    registry,
    config,
    parent,
    chain: [],
    block,
    timeoutMs: 1_000,
  });
  assert.equal(Object.isFrozen(seenJob), true);
  assert.equal(seenJob.height, block.height);
  assert.equal(completed.prevHash, block.prevHash);
  assert.equal(completed.merkleRoot, block.merkleRoot);
  assert.equal(completed.work.target, target.toString(16));
  assert.equal(block.work, undefined);
});

test("provider cannot submit a block or override candidate fields", async () => {
  const block = candidate();
  await assert.rejects(
    mineCandidateWithProvider({
      provider: async () => ({ nonce: 0, block: { hash: "00".repeat(32) } }),
      registry: new MiningJobRegistry(),
      config,
      parent,
      chain: [],
      block,
      timeoutMs: 1_000,
    }),
    { code: "MINING_PROVIDER_RESPONSE_INVALID" },
  );
});

test("deadline aborts the provider and releases the proposer", async () => {
  let observedAbort = false;
  await assert.rejects(
    mineCandidateWithProvider({
      provider: (_job, { signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          observedAbort = true;
          reject(new Error("provider aborted"));
        }, { once: true });
      }),
      registry: new MiningJobRegistry(),
      config,
      parent,
      chain: [],
      block: candidate(),
      timeoutMs: 10,
    }),
    { code: "MINING_PROVIDER_TIMEOUT" },
  );
  assert.equal(observedAbort, true);
});

test("node cancellation aborts external work", async () => {
  const controller = new AbortController();
  const pending = mineCandidateWithProvider({
    provider: (_job, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
    }),
    registry: new MiningJobRegistry(),
    config,
    parent,
    chain: [],
    block: candidate(),
    signal: controller.signal,
    timeoutMs: 1_000,
  });
  controller.abort();
  await assert.rejects(pending, { code: "MINING_PROVIDER_ABORTED" });
});

test("provider response rejects exotic prototypes and proxy inspection failures", async () => {
  const cases = [
    Object.assign(Object.create({ inherited: true }), { nonce: 0 }),
    Object.assign(new Date(0), { nonce: 0 }),
    new Proxy({ nonce: 0 }, {
      getPrototypeOf() { throw new Error("hostile prototype trap"); },
    }),
  ];
  for (const response of cases) {
    await assert.rejects(
      mineCandidateWithProvider({
        provider: async () => response,
        registry: new MiningJobRegistry(),
        config,
        parent,
        chain: [],
        block: candidate(),
        timeoutMs: 1_000,
      }),
      { code: "MINING_PROVIDER_RESPONSE_INVALID" },
    );
  }
});

test("invalid nonce and proof cannot be accepted", async () => {
  await assert.rejects(
    mineCandidateWithProvider({
      provider: async () => ({ nonce: -1 }),
      registry: new MiningJobRegistry(),
      config,
      parent,
      chain: [],
      block: candidate(),
      timeoutMs: 1_000,
    }),
    { code: "MINING_PROVIDER_RESPONSE_INVALID" },
  );

  const block = candidate();
  const header = {
    chainId: config.chainId,
    height: block.height,
    parentHash: block.prevHash,
    merkleRoot: block.merkleRoot,
    timestamp: block.timestamp,
    target,
    nonce: 0,
  };
  while (workHash(header) <= target) header.nonce += 1;
  await assert.rejects(
    mineCandidateWithProvider({
      provider: async () => ({ nonce: header.nonce }),
      registry: new MiningJobRegistry(),
      config,
      parent,
      chain: [],
      block,
      timeoutMs: 1_000,
    }),
    { code: "POW_INVALID" },
  );
});


test("provider rejects a solution when the live chain tip advances while mining", async () => {
  let liveTip = parent;
  const block = candidate();
  await assert.rejects(
    mineCandidateWithProvider({
      provider: async (job) => {
        const result = solve(job);
        liveTip = {
          height: parent.height + 1,
          hash: "cd".repeat(32),
          timestamp: parent.timestamp + 2_000,
        };
        return { nonce: result.nonce };
      },
      registry: new MiningJobRegistry(),
      config,
      parent,
      chain: [],
      block,
      getCurrentTip: () => liveTip,
      timeoutMs: 1_000,
    }),
    { code: "MINING_JOB_STALE" },
  );
});
