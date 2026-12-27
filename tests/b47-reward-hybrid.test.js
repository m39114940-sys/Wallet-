import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RewardClaimStore, identityFromPublicKey } from "../node/reward-claim-store.js";

function makeKeys() {
  const pub = "pubkey-A";
  const identity = identityFromPublicKey(pub);
  const verify = (pk, msg, sig) => pk === pub && sig === `sig:${msg}`;
  return { pub, identity, verify };
}

test("B47 hybrid: claim without signature rejected", async () => {
  const s = new RewardClaimStore({});
  const { identity } = makeKeys();
  assert.rejects(async () => await s.recordClaim({ identity, height: 1, blockHash: "h", publicKey: "pubkey-A" }), (e) => e.code === "REWARD_CLAIM_SIGNATURE_REQUIRED");
});

test("B47 hybrid: valid signature accepted", async () => {
  const s = new RewardClaimStore({});
  const { pub, identity, verify } = makeKeys();
  const msg = `c:1:h:reward-claim`.replace("c", "");
  // chainId null -> message ":1:h:reward-claim"
  const message = `:1:h:reward-claim`;
  const sig = `sig:${message}`;
  const r = await s.recordClaim({ identity, height: 1, blockHash: "h", publicKey: pub, signature: sig, chainId: null, verifyHybrid: verify });
  assert.ok(r);
});

test("B47 hybrid: tampered signature rejected", async () => {
  const s = new RewardClaimStore({});
  const { pub, identity, verify } = makeKeys();
  assert.rejects(async () => await s.recordClaim({ identity, height: 2, blockHash: "h2", publicKey: pub, signature: "sig:bad", chainId: null, verifyHybrid: verify }), (e) => e.code === "REWARD_CLAIM_SIGNATURE_INVALID");
});

test("B47 hybrid: wrong key rejected", async () => {
  const s = new RewardClaimStore({});
  const { identity, verify } = makeKeys();
  assert.rejects(async () => await s.recordClaim({ identity, height: 3, blockHash: "h3", publicKey: "pubkey-B", signature: "sig:x", chainId: null, verifyHybrid: verify }), (e) => e.code === "REWARD_CLAIM_IDENTITY_MISMATCH");
});

test("B47 hybrid: replay after restart rejected", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-"));
  const file = path.join(dir, "claims.jsonl");
  const pub = "pubkey-A";
  const identity = identityFromPublicKey(pub);
  const verify = (pk, msg, sig) => pk === pub && sig === "replaysig";
  const sig = "replaysig";
  const s1 = new RewardClaimStore({ filePath: file });
  await s1.recordClaim({ identity, height: 4, blockHash: "h4", publicKey: pub, signature: sig, chainId: null, verifyHybrid: verify });
  const s2 = new RewardClaimStore({ filePath: file });
  assert.rejects(async () => await s2.recordClaim({ identity, height: 5, blockHash: "h5", publicKey: pub, signature: sig, chainId: null, verifyHybrid: verify }), (e) => e.code === "REWARD_CLAIM_REPLAY");
});
