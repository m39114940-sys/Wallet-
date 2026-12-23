import test from "node:test";
import assert from "node:assert/strict";
import { MiningAntiCheat } from "../node/p2p-mining-anti-cheat.js";

test("announcement quota", () => {
  const ac = new MiningAntiCheat();
  for (let i = 0; i < 16; i++) ac.checkAnnouncementQuota("p1");
  assert.throws(() => ac.checkAnnouncementQuota("p1"), (e) => e.code === "MINING_AC_ANNOUNCEMENT_QUOTA_EXCEEDED");
});

test("solution rate", () => {
  const ac = new MiningAntiCheat();
  for (let i = 0; i < 8; i++) ac.checkSolutionRate("p1", 1000);
  assert.throws(() => ac.checkSolutionRate("p1", 1000), (e) => e.code === "MINING_AC_SOLUTION_RATE_EXCEEDED");
});

test("solution duplicate", () => {
  const ac = new MiningAntiCheat();
  assert.equal(ac.checkSolutionDuplicate("s1"), true);
  assert.throws(() => ac.checkSolutionDuplicate("s1"), (e) => e.code === "MINING_AC_DUPLICATE_SOLUTION");
});

test("hop count", () => {
  const ac = new MiningAntiCheat();
  assert.equal(ac.checkHopCount({ hopCount: 2 }), true);
  assert.throws(() => ac.checkHopCount({ hopCount: 99 }), (e) => e.code === "MINING_AC_HOP_EXCEEDED");
});
