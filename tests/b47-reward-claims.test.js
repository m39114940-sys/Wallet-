import { test } from "node:test";
import assert from "node:assert/strict";
import { RewardClaimStore, identityFromPublicKey } from "../node/reward-claim-store.js";
import { BrowserResourceAdapter } from "../node/browser-resource-adapter.js";

function keys() {
  const pub = "pubkey-A";
  const identity = identityFromPublicKey(pub);
  const verify = (pk, msg, sig) => pk === pub && sig === `sig:${msg}`;
  return { pub, identity, verify };
}

test("B47 claims: duplicate claim rejected", async () => {
  const store = new RewardClaimStore();
  const { pub, identity, verify } = keys();
  const msg = `:1:h:reward-claim`;
  await store.recordClaim({ identity, height: 1, blockHash: "h", publicKey: pub, signature: `sig:${msg}`, chainId: null, verifyHybrid: verify });
  assert.rejects(async () => await store.recordClaim({ identity, height: 1, blockHash: "h", publicKey: pub, signature: `sig:${msg}`, chainId: null, verifyHybrid: verify }), (e) => e.code === "REWARD_SECURITY_DUPLICATE_CREDIT");
});

test("B47 claims: blocked peer rejected", async () => {
  const store = new RewardClaimStore();
  const { pub, identity, verify } = keys();
  store.blockPeer("p");
  const msg = `:2:h2:reward-claim`;
  assert.rejects(async () => await store.recordClaim({ identity, height: 2, blockHash: "h2", peerId: "p", publicKey: pub, signature: `sig:${msg}`, chainId: null, verifyHybrid: verify }), (e) => e.code === "REWARD_CLAIM_PEER_BLOCKED");
});

test("B47 claims: stats track duplicates", async () => {
  const store = new RewardClaimStore();
  const { pub, identity, verify } = keys();
  const msg = `:3:h3:reward-claim`;
  await store.recordClaim({ identity, height: 3, blockHash: "h3", publicKey: pub, signature: `sig:${msg}`, chainId: null, verifyHybrid: verify });
  try { await store.recordClaim({ identity, height: 3, blockHash: "h3", publicKey: pub, signature: `sig:${msg}`, chainId: null, verifyHybrid: verify }); } catch {}
  assert.equal(store.stats().duplicateClaims, 1);
});

test("B47 claims: missing signature rejected", async () => {
  const store = new RewardClaimStore();
  const { identity } = keys();
  assert.rejects(async () => await store.recordClaim({ identity, height: 4, blockHash: "h4", publicKey: "pubkey-A" }), (e) => e.code === "REWARD_CLAIM_SIGNATURE_REQUIRED");
});

test("B47 browser adapter: reads signals", async () => {
  const nav = { hardwareConcurrency: 4, deviceMemory: 8, getBattery: async () => ({ level: 0.5, charging: true }) };
  const adapter = new BrowserResourceAdapter({ navigator: nav, document: { visibilityState: "visible" } });
  const r = await adapter.read();
  assert.equal(r.batteryLevel, 0.5);
  assert.equal(r.cpuCount, 4);
});
