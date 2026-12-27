import { test } from "node:test";
import assert from "node:assert/strict";
import { RewardClaimStore } from "../node/reward-claim-store.js";
import { BrowserResourceAdapter } from "../node/browser-resource-adapter.js";

test("B47 claims: duplicate claim rejected", () => {
  const store = new RewardClaimStore({ hybrid: false });
  store.recordClaim({ identity: "m", height: 1, blockHash: "h" });
  assert.throws(() => store.recordClaim({ identity: "m", height: 1, blockHash: "h" }), (e) => e.code === "REWARD_SECURITY_DUPLICATE_CREDIT");
});

test("B47 claims: blocked peer rejected", () => {
  const store = new RewardClaimStore({ hybrid: false });
  store.blockPeer("p");
  assert.throws(() => store.recordClaim({ identity: "m", height: 2, blockHash: "h2", peerId: "p" }), (e) => e.code === "REWARD_CLAIM_PEER_BLOCKED");
});

test("B47 claims: stats track duplicates", () => {
  const store = new RewardClaimStore({ hybrid: false });
  store.recordClaim({ identity: "m", height: 3, blockHash: "h3" });
  try { store.recordClaim({ identity: "m", height: 3, blockHash: "h3" }); } catch {}
  assert.equal(store.stats().duplicateClaims, 1);
});

test("B47 browser adapter: reads signals", async () => {
  const nav = { hardwareConcurrency: 4, deviceMemory: 8, getBattery: async () => ({ level: 0.5, charging: true }) };
  const adapter = new BrowserResourceAdapter({ navigator: nav, document: { visibilityState: "visible" } });
  const r = await adapter.read();
  assert.equal(r.batteryLevel, 0.5);
  assert.equal(r.cpuCount, 4);
});
