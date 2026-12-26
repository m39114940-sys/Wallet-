import { test } from "node:test";
import assert from "node:assert/strict";
import { runStressScale, stressSizes } from "../node/stress-scale.js";

test("B29 item 1-4: graded stress scale keeps correctness and bounds", async () => {
  const sizes = stressSizes();
  const result = await runStressScale({ sizes });
  assert.equal(result.results.length, sizes.length);
  for (const r of result.results) {
    assert.equal(r.consensus, true, `consensus failed at ${r.nodeCount} nodes`);
    assert.equal(r.noDoubleCredits, true, `double credit at ${r.nodeCount} nodes`);
    assert.equal(r.acceptedEqualsSettled, true, `accepted != settled at ${r.nodeCount} nodes`);
    assert.equal(r.recoveryOk, true, `recovery failed at ${r.nodeCount} nodes`);
    assert.ok(r.rejectionsByCode && Object.keys(r.rejectionsByCode).length > 0, "flood peer must be refused");
    if (r.nodeCount === 100) {
      assert.ok(r.heapPeakBytes <= r.limits.heapBytes, "heap bound");
      assert.ok(r.storageBytes <= r.limits.storageBytes, "storage bound");
    }
  }
});
