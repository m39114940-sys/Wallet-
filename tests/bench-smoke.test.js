import { test } from "node:test";
import assert from "node:assert/strict";
import { runBench } from "../scripts/bench.mjs";

test("bench smoke runs fast", { timeout: 30_000 }, async () => {
  const t0 = Date.now();
  const r = await runBench({ txs: 20, nodes: 10, vrf: 5, writeEvidence: false });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 30_000, `took ${elapsed}ms`);
  assert.ok(r.metrics.mempool_submit_ms);
  assert.equal(r.bounds.mempool_respects_limit, true);
  assert.equal(r.bounds.rate_limiter_holds, true);
});
