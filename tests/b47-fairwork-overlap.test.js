import { test } from "node:test";
import assert from "node:assert/strict";
import { FairWorkAccountant } from "../node/reward-security.js";

test("B47 fairwork: overlapping ranges across miners rejected", () => {
  const fw = new FairWorkAccountant();
  fw.registerJob("job", 10, { a: 5, b: 5 });
  fw.recordShare("job", "a", { start: 0, count: 5 }, 5);
  assert.throws(() => fw.recordShare("job", "b", { start: 3, count: 5 }, 5), (e) => e.code === "FAIR_WORK_OVERLAPPING_RANGE");
});

test("B47 fairwork: disjoint ranges accepted", () => {
  const fw = new FairWorkAccountant();
  fw.registerJob("job2", 10, { a: 5, b: 5 });
  fw.recordShare("job2", "a", { start: 0, count: 5 }, 5);
  fw.recordShare("job2", "b", { start: 5, count: 5 }, 5);
  assert.equal(fw.isJobComplete("job2"), true);
});
