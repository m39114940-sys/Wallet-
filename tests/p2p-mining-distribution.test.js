import test from "node:test";
import assert from "node:assert/strict";
import { MiningDistributor } from "../node/p2p-mining-distribution.js";

test("selectTargets bounded", () => {
  const d = new MiningDistributor({ fanout: 2 });
  for (let i = 0; i < 10; i++) d.addPeer(`p${i}`);
  const t = d.selectTargets();
  assert.equal(t.length, 2);
});

test("removePeer", () => {
  const d = new MiningDistributor({ fanout: 2 });
  d.addPeer("p1");
  d.removePeer("p1");
  assert.equal(d.stats().peers, 0);
});

test("recordSolution idempotent", () => {
  const d = new MiningDistributor();
  assert.equal(d.recordSolution("s1"), true);
  assert.equal(d.recordSolution("s1"), false);
});

test("isStaleJob", () => {
  const d = new MiningDistributor();
  assert.equal(d.isStaleJob("nope", 1, "p"), true);
});
