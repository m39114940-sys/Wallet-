import { test } from "node:test";
import assert from "node:assert/strict";
import { TxReplayGuard } from "../../node/tx-security.js";

test("B76 guard: full cache evicts the oldest non-durable entry", () => {
  const guard = new TxReplayGuard({ maxEntries: 2 });
  guard.mark("c", "a");
  guard.mark("c", "b");
  guard.mark("c", "c");
  assert.equal(guard.has("c", "a"), false);
  assert.equal(guard.has("c", "b"), true);
  assert.equal(guard.has("c", "c"), true);
});

test("B76 guard: TTL expiry removes stale entries", async () => {
  const guard = new TxReplayGuard({ ttlMs: 10 });
  guard.mark("c", "a");
  assert.equal(guard.has("c", "a"), true);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(guard.has("c", "a"), false);
  assert.doesNotThrow(() => guard.check("c", "a"));
});

test("B76 guard: eviction does not allow replay of a durable (paid) tx", () => {
  const guard = new TxReplayGuard({ maxEntries: 1 });
  guard.mark("c", "paid", { durable: true });
  guard.mark("c", "other"); // evicts the cache slot, but durable id survives
  assert.throws(() => guard.check("c", "paid"), (e) => e.code === "TX_REPLAY");
  assert.equal(guard.has("c", "paid"), true);
});

test("B76 guard: resolver keeps evicted durable state fail-closed", () => {
  const durable = new Set(["paid"]);
  const guard = new TxReplayGuard({ maxEntries: 1, isDurable: (_c, id) => durable.has(id) });
  guard.mark("c", "paid");
  guard.mark("c", "other");
  assert.throws(() => guard.check("c", "paid"), (e) => e.code === "TX_REPLAY");
});