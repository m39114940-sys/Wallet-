import { test } from "node:test";
import assert from "node:assert/strict";
import { createMlDsa65Provider } from "../chain/pqc/provider.js";
import { signPqc, verifyPqc } from "../js/hybrid-pqc-bridge.js";
import { signVotePqc, verifyVotePqc, hybridVoteMessage } from "../node/hybrid-vote-signing.js";
import { P2PDDoSGuard } from "../node/p2p-ddos-guard.js";
import { MiningDistributor } from "../node/p2p-mining-distribution.js";
import { estimateFee } from "../node/fee-market.js";

function toHex(bytes) { return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join(""); }

test("B46: PQC sign and verify", () => {
  const provider = createMlDsa65Provider();
  const seed = new Uint8Array(32); seed[0] = 7;
  const kp = provider.keygen(seed);
  const pub = toHex(kp.publicKey);
  const sig = signPqc(kp.secretKey, "hello");
  assert.equal(verifyPqc(pub, "hello", sig), true);
  assert.equal(verifyPqc(pub, "hello!", sig), false);
  assert.equal(verifyPqc(pub, "hello", sig.slice(0, -2) + "00"), false);
});

test("B46: hybrid vote sign and verify", () => {
  const provider = createMlDsa65Provider();
  const seed = new Uint8Array(32); seed[0] = 9;
  const kp = provider.keygen(seed);
  const pub = toHex(kp.publicKey);
  const sig = signVotePqc(kp.secretKey, { chainId: "c", type: "precommit", height: 5, round: 1, blockHash: "a".repeat(64) });
  assert.equal(verifyVotePqc(pub, { chainId: "c", type: "precommit", height: 5, round: 1, blockHash: "a".repeat(64) }, sig), true);
  assert.equal(verifyVotePqc(pub, { chainId: "c", type: "precommit", height: 5, round: 1, blockHash: "b".repeat(64) }, sig), false);
});

test("B46: guard rejects oversized and flood", () => {
  const g = new P2PDDoSGuard({ maxMessageBytes: 10, ratePerSec: 1, burst: 1 });
  assert.equal(g.allow("p", 5), true);
  assert.equal(g.allow("p", 5), false);
  assert.equal(g.allow("p", 100), false);
  assert.ok(g.stats().rejected >= 2);
});

test("B46: scoring blocks bad peer", () => {
  const d = new MiningDistributor({ fanout: 2 });
  d.addPeer("bad");
  for (let i = 0; i < 5; i++) d.penalizePeer("bad");
  assert.equal(d.isBlocked("bad"), true);
  assert.ok(d.stats().rejected >= 5);
});

test("B46: fee estimate from mempool", () => {
  const r = estimateFee([{ feeRate: 2 }, { feeRate: 4 }, { feeRate: 10 }], { minFeeRate: 1, maxFeeRate: 100 });
  assert.equal(r.feeRate, 4);
  assert.ok(r.waitBlocks >= 1);
});
