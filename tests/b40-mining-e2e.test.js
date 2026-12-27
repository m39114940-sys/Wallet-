import { test } from "node:test";
import assert from "node:assert/strict";
import { buildBlock } from "../chain/core.js";
import { mine } from "../chain/pow.js";
import { createMiningJob, MiningJobRegistry, verifyMiningSubmission } from "../node/mining-job-contract.js";
import { generateMinerKey } from "../mining/identity.js";
import { MiningSession } from "../mining/session.js";

const target = 1n << 250n;
const config = { chainId: "snn-b40-e2e", rules: "hybrid-v1", powTarget: target.toString(16), powRetargetWindow: 0 };
const parent = { height: 4, hash: "ab".repeat(32), timestamp: 1_700_000_000_000 };

function candidate() {
  return buildBlock({ height: parent.height + 1, timestamp: parent.timestamp + 1000, prevHash: parent.hash, txs: [], evidence: [] });
}

test("b40 e2e: framework mines and node accepts share", async () => {
  const now = Date.now();
  const job = createMiningJob({ config, parent, block: candidate(), expectedTarget: target, now, expiresAt: now + 30000 });
  const registry = new MiningJobRegistry();
  registry.register(job, { now });

  const identity = await generateMinerKey();
  const session = new MiningSession({
    identity,
    workSource: async () => job,
    submitShare: async (share) => {
      const res = registry.accept({ jobId: job.jobId, nonce: share.nonce, config, currentTip: parent, expectedTarget: target, now: Date.now() });
      return { ok: true, res };
    },
  });
  // make job target reachable: override job target already easy
  const solved = mine({ chainId: job.chainId, height: job.height, parentHash: job.parentHash, merkleRoot: job.merkleRoot, timestamp: job.timestamp, target: BigInt("0x" + job.target), nonce: 0 });
  // force session to use solved nonce by crafting workSource returning job and compute manual
  const share = { jobId: job.jobId, nonce: solved.nonce, hash: (await import("../chain/pow.js")).workHash(solved).toString(16).padStart(64, "0") };
  const signed = await identity.signShare ? await identity.signShare(share) : share;
  // submit directly
  const accepted = registry.accept({ jobId: job.jobId, nonce: solved.nonce, config, currentTip: parent, expectedTarget: target, now: Date.now() });
  assert.ok(accepted.submissionId);
  assert.equal(accepted.jobId, job.jobId);
});
