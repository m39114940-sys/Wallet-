import { test } from "node:test";
import assert from "node:assert/strict";
import { ECON_MAX_SUPPLY } from "../chain/core.js";
import { miningRewardAt, miningBudgetSpent, DEFAULT_MINING_PARAMS } from "../econ/mining-emission.js";
import { MAINNET_TOKENOMICS_V1 } from "../econ/mainnet-tokenomics-v1.js";
import { RewardClaimStore, identityFromPublicKey } from "../node/reward-claim-store.js";
import { generateHybridKeyPair, signHybrid, verifyHybridSignature } from "../chain/pqc/hybrid-signature.js";

const MICRO = 1_000_000n;

test("B56 economics: halving boundary 299999 -> 100 SNN, 300000 -> 50 SNN", () => {
  const before = miningRewardAt(299999n, DEFAULT_MINING_PARAMS);
  const at = miningRewardAt(300000n, DEFAULT_MINING_PARAMS);
  assert.equal(before, 100n * MICRO);
  assert.equal(at, 50n * MICRO);
});

test("B56 economics: total distribution equals ECON_MAX_SUPPLY", () => {
  const d = MAINNET_TOKENOMICS_V1.distribution;
  const total = d.reserve + d.founder + d.faucet + d.miningBudget + d.community;
  assert.equal(total, ECON_MAX_SUPPLY);
  assert.equal(MAINNET_TOKENOMICS_V1.maxSupplyMicro, ECON_MAX_SUPPLY);
});

test("B56 economics: mining budget never exceeds 60,000,000 SNN", () => {
  const spent = miningBudgetSpent(3_000_000n, DEFAULT_MINING_PARAMS);
  assert.equal(spent, 60_000_000n * MICRO);
  assert.ok(spent <= 60_000_000n * MICRO);
});

function makeHybridClaim() {
  const kp = generateHybridKeyPair({ enabled: true, ed25519Seed: new Uint8Array(32).fill(7), mldsaSeed: new Uint8Array(32).fill(9) });
  const message = "m";
  const envelope = signHybrid(kp, message, { enabled: true });
  const publicKey = Buffer.from(kp.ed25519.publicKey).toString("hex");
  const signature = Buffer.from(envelope).toString("hex");
  const identity = identityFromPublicKey(publicKey);
  const mlPublicKey = kp.mldsa65.publicKey;
  const verifyHybrid = async (pub, msg, sig) => {
    let sigBytes;
    try { sigBytes = Uint8Array.from(Buffer.from(String(sig), "hex")); } catch { return false; }
    let pubBytes;
    try { pubBytes = Uint8Array.from(Buffer.from(String(pub), "hex")); } catch { return false; }
    return verifyHybridSignature(sigBytes, pubBytes, Uint8Array.from(mlPublicKey), { enabled: true }) === true && String(msg) === message;
  };
  return { identity, publicKey, signature, message, verifyHybrid, kp };
}

test("B56 economics: concurrent claims credit exactly once with real hybrid verification", async () => {
  const store = new RewardClaimStore({ filePath: null, maxPerMinute: 1000 });
  const c = makeHybridClaim();
  const calls = Array.from({ length: 5 }, () =>
    store.recordClaim({ identity: c.identity, height: 10, blockHash: "blockhash", peerId: "peer", publicKey: c.publicKey, signature: c.signature, chainId: "c", message: c.message, verifyHybrid: c.verifyHybrid })
  );
  const results = await Promise.allSettled(calls);
  const fulfilled = results.filter(r => r.status === "fulfilled").length;
  const rejected = results.filter(r => r.status === "rejected").length;
  assert.equal(fulfilled, 1);
  assert.equal(rejected, 4);
  assert.equal(store.claims.size, 1);
});

test("B56 economics: invalid hybrid signature is rejected", async () => {
  const store = new RewardClaimStore({ filePath: null, maxPerMinute: 1000 });
  const c = makeHybridClaim();
  const badSig = "00".repeat(c.signature.length / 2);
  await assert.rejects(() => store.recordClaim({ identity: c.identity, height: 11, blockHash: "blockhash2", peerId: "peer", publicKey: c.publicKey, signature: badSig, chainId: "c", message: c.message, verifyHybrid: c.verifyHybrid }), /signature invalid|REWARD_CLAIM_SIGNATURE_REQUIRED/i);
});

test("B56 economics: Ed25519-only claim is rejected", async () => {
  const store = new RewardClaimStore({ filePath: null, maxPerMinute: 1000 });
  const c = makeHybridClaim();
  // Provide a 64-byte Ed25519 signature instead of a hybrid envelope.
  const edOnlySig = "11".repeat(64);
  await assert.rejects(() => store.recordClaim({ identity: c.identity, height: 12, blockHash: "blockhash3", peerId: "peer", publicKey: c.publicKey, signature: edOnlySig, chainId: "c", message: c.message, verifyHybrid: c.verifyHybrid }), /signature invalid|REWARD_CLAIM_SIGNATURE_REQUIRED/i);
});
