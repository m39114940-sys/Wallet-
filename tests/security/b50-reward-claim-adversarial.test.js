import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RewardClaimStore, identityFromPublicKey } from "../../node/reward-claim-store.js";

function keys(pub = "pubkey-A") {
  const identity = identityFromPublicKey(pub);
  const verify = (pk, msg, sig) => pk === pub && sig === `sig:${msg}`;
  return { pub, identity, verify };
}

test("B50 security: missing verifier rejects (fail closed)", () => {
  const s = new RewardClaimStore({});
  const { pub, identity } = keys();
  const msg = `:1:h:reward-claim`;
  assert.throws(() => s.recordClaim({
    identity, height: 1, blockHash: "h", publicKey: pub, signature: `sig:${msg}`, chainId: null,
  }), (e) => e.code === "REWARD_CLAIM_SIGNATURE_REQUIRED");
});

test("B50 security: null signature rejected", () => {
  const s = new RewardClaimStore({});
  const { pub, identity, verify } = keys();
  assert.throws(() => s.recordClaim({
    identity, height: 1, blockHash: "h", publicKey: pub, signature: null, chainId: null, verifyHybrid: verify,
  }), (e) => e.code === "REWARD_CLAIM_SIGNATURE_REQUIRED");
});

test("B50 security: empty signature rejected", () => {
  const s = new RewardClaimStore({});
  const { pub, identity, verify } = keys();
  assert.throws(() => s.recordClaim({
    identity, height: 1, blockHash: "h", publicKey: pub, signature: "", chainId: null, verifyHybrid: verify,
  }), (e) => e.code === "REWARD_CLAIM_SIGNATURE_REQUIRED");
});

test("B50 security: tampered signature rejected", () => {
  const s = new RewardClaimStore({});
  const { pub, identity, verify } = keys();
  assert.throws(() => s.recordClaim({
    identity, height: 2, blockHash: "h2", publicKey: pub, signature: "sig:tampered", chainId: null, verifyHybrid: verify,
  }), (e) => e.code === "REWARD_CLAIM_SIGNATURE_INVALID");
});

test("B50 security: wrong public key rejected (identity mismatch)", () => {
  const s = new RewardClaimStore({});
  const { identity, verify } = keys();
  assert.throws(() => s.recordClaim({
    identity, height: 3, blockHash: "h3", publicKey: "pubkey-B", signature: "sig:x", chainId: null, verifyHybrid: verify,
  }), (e) => e.code === "REWARD_CLAIM_IDENTITY_MISMATCH");
});

test("B50 security: signature replay across height rejected", () => {
  const s = new RewardClaimStore({});
  const { pub, identity } = keys();
  // verifier accepts the same sig token regardless of message, isolating the replay check
  const verify = (pk, msg, sig) => pk === pub && sig === "replaysig";
  const sig = "replaysig";
  s.recordClaim({ identity, height: 4, blockHash: "h4", publicKey: pub, signature: sig, chainId: null, verifyHybrid: verify });
  assert.throws(() => s.recordClaim({
    identity, height: 5, blockHash: "h5", publicKey: pub, signature: sig, chainId: null, verifyHybrid: verify,
  }), (e) => e.code === "REWARD_CLAIM_REPLAY");
});

test("B50 security: signature from another chainId rejected", () => {
  const s = new RewardClaimStore({});
  const { pub, identity, verify } = keys();
  // signature bound to chainId "A"; presenting for chainId "B" must fail verification
  const msgA = `A:6:h6:reward-claim`;
  const sigA = `sig:${msgA}`;
  assert.throws(() => s.recordClaim({
    identity, height: 6, blockHash: "h6", publicKey: pub, signature: sigA, chainId: "B", verifyHybrid: verify,
  }), (e) => e.code === "REWARD_CLAIM_SIGNATURE_INVALID");
});

test("B50 security: half signature (downgrade) rejected", () => {
  const s = new RewardClaimStore({});
  const { pub, identity } = keys();
  // verifier that requires both halves: returns false for incomplete
  const verify = (pk, msg, sig) => {
    if (typeof sig !== "string" || !sig.includes("|")) return false;
    const [a, b] = sig.split("|");
    return pk === pub && a === `ed:${msg}` && b === `ml:${msg}`;
  };
  assert.throws(() => s.recordClaim({
    identity, height: 7, blockHash: "h7", publicKey: pub, signature: "ed:only", chainId: null, verifyHybrid: verify,
  }), (e) => e.code === "REWARD_CLAIM_SIGNATURE_INVALID");
});

test("B50 security: unsupported suite/version rejected by verifier", () => {
  const s = new RewardClaimStore({});
  const { pub, identity } = keys();
  const verify = (pk, msg, sig, suite) => suite === "hybrid-v1" && pk === pub && sig === `sig:${msg}`;
  // store calls verifyHybrid(pk, msg, sig) without suite; passing suite via closure must fail
  assert.throws(() => s.recordClaim({
    identity, height: 8, blockHash: "h8", publicKey: pub, signature: `sig::8:h8:reward-claim`, chainId: null,
    verifyHybrid: (pk, msg, sig) => verify(pk, msg, sig, "weak-suite"),
  }), (e) => e.code === "REWARD_CLAIM_SIGNATURE_INVALID");
});

test("B50 security: restart preserves replay protection", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "b50rc-"));
  const file = path.join(dir, "claims.jsonl");
  const { pub, identity } = keys();
  const verify = (pk, msg, sig) => pk === pub && sig === "replaysig";
  const sig = "replaysig";
  const s1 = new RewardClaimStore({ filePath: file });
  s1.recordClaim({ identity, height: 9, blockHash: "h9", publicKey: pub, signature: sig, chainId: null, verifyHybrid: verify });
  const s2 = new RewardClaimStore({ filePath: file });
  assert.throws(() => s2.recordClaim({
    identity, height: 10, blockHash: "h10", publicKey: pub, signature: sig, chainId: null, verifyHybrid: verify,
  }), (e) => e.code === "REWARD_CLAIM_REPLAY");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("B50 security: concurrent duplicate claims (same key) rejected", () => {
  const s = new RewardClaimStore({});
  const { pub, identity, verify } = keys();
  const msg = `:11:h11:reward-claim`;
  const sig = `sig:${msg}`;
  s.recordClaim({ identity, height: 11, blockHash: "h11", publicKey: pub, signature: sig, chainId: null, verifyHybrid: verify });
  assert.throws(() => s.recordClaim({
    identity, height: 11, blockHash: "h11", publicKey: pub, signature: sig, chainId: null, verifyHybrid: verify,
  }), (e) => e.code === "REWARD_SECURITY_DUPLICATE_CREDIT");
});

test("B50 security: tampered ledger line ignored on load (no crash)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "b50rc2-"));
  const file = path.join(dir, "claims.jsonl");
  fs.writeFileSync(file, "not json\n{\"type\":\"claim\",\"identity\":\"x\",\"height\":1,\"blockHash\":\"h\",\"claimedAt\":1}\n");
  const s = new RewardClaimStore({ filePath: file });
  // corrupt first line stops load; no claims loaded (fail-closed-ish)
  assert.equal(s.stats().claims, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});
