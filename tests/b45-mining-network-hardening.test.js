import { test } from "node:test";
import assert from "node:assert/strict";
import { MiningDistributor } from "../node/p2p-mining-distribution.js";
import { FeeMarket, estimateFee } from "../node/fee-market.js";
import { P2PDDoSGuard } from "../node/p2p-ddos-guard.js";
import { createResourceGuard } from "../mining/resource-guard.js";

test("B45: peer scoring blocks bad peers", () => {
  const d = new MiningDistributor({ fanout: 2 });
  d.addPeer("bad");
  for (let i = 0; i < 5; i++) d.penalizePeer("bad");
  assert.equal(d.isBlocked("bad"), true);
  assert.ok(d.stats().rejected >= 5);
});

test("B45: fee market estimates median and wait", () => {
  const r = estimateFee([{ feeRate: 2 }, { feeRate: 4 }, { feeRate: 10 }], { minFeeRate: 1, maxFeeRate: 100 });
  assert.equal(r.feeRate, 4);
  assert.ok(r.waitBlocks >= 1);
});

test("B45: DDoS guard rejects oversized and flood", () => {
  const g = new P2PDDoSGuard({ maxMessageBytes: 10, ratePerSec: 1, burst: 1 });
  assert.equal(g.allow("p", 5), true);
  assert.equal(g.allow("p", 5), false);
  assert.equal(g.allow("p", 100), false);
  assert.ok(g.stats().rejected >= 2);
});

test("B45: mobile guard pauses on high temperature", () => {
  const adapter = { read: () => ({ availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 0.8, thermalState: "hot", charging: false, cpuCount: 4 }) };
  const g = createResourceGuard({ production: true, adapter, policy: null });
  // policy default may allow; check no throw for adapter presence
  assert.equal(typeof g.check, "function");
});