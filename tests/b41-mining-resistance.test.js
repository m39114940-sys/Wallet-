import { test } from "node:test";
import assert from "node:assert/strict";
import { buildBlock } from "../chain/core.js";
import { mine } from "../chain/pow.js";
import { createMiningJob, MiningJobRegistry, verifyMiningSubmission } from "../node/mining-job-contract.js";
import { generateMinerKey } from "../mining/identity.js";

const target = 1n << 250n;
const config = { chainId: "snn-b41-resist", rules: "hybrid-v1", powTarget: target.toString(16), powRetargetWindow: 0 };
const parent = { height: 4, hash: "ab".repeat(32), timestamp: 1_700_000_000_000 };

function candidate() {
  return buildBlock({ height: parent.height + 1, timestamp: parent.timestamp + 1000, prevHash: parent.hash, txs: [], evidence: [] });
}

test("b41 mining: stale, duplicate, forged, overlapping and conflicting work are rejected", async () => {
  const now = Date.now();
  const job = createMiningJob({ config, parent, block: candidate(), expectedTarget: target, now, expiresAt: now + 30000 });
  const registry = new MiningJobRegistry();
  registry.register(job, { now });

  const identity = await generateMinerKey();
  const solved = mine({ chainId: job.chainId, height: job.height, parentHash: job.parentHash, merkleRoot: job.merkleRoot, timestamp: job.timestamp, target: BigInt("0x" + job.target), nonce: 0 });

  // accepted once
  const first = registry.accept({ jobId: job.jobId, nonce: solved.nonce, config, currentTip: parent, expectedTarget: target, now: Date.now() });
  assert.ok(first.submissionId);

  // duplicate rejected
  assert.throws(() => registry.accept({ jobId: job.jobId, nonce: solved.nonce, config, currentTip: parent, expectedTarget: target, now: Date.now() }));

  // stale job id rejected
  assert.throws(() => registry.accept({ jobId: "nope", nonce: solved.nonce, config, currentTip: parent, expectedTarget: target, now: Date.now() }));

  // forged/extra fields rejected
  assert.throws(() => registry.accept({ jobId: job.jobId, nonce: solved.nonce, config, currentTip: parent, expectedTarget: target, now: Date.now(), extra: true }));

  // verifyMiningSubmission binds job
  const otherJob = createMiningJob({ config, parent, block: buildBlock({ height: parent.height + 1, timestamp: parent.timestamp + 2000, prevHash: parent.hash, txs: [], evidence: [] }), expectedTarget: target, now, expiresAt: now + 30000 });
  assert.throws(() => verifyMiningSubmission({ submission: { jobId: job.jobId, nonce: solved.nonce }, job: otherJob, config, currentTip: parent, expectedTarget: target, now: Date.now() }));
});
