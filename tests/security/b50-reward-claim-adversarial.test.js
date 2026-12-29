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

test("B50 security: missing verifier rejects (fail closed)", async () => {
  const s = new RewardClaimStore({});
  const { pub, identity } = keys();
  const msg = `:1:h:reward-claim`;
  assert.rejects(async () => await s.recordClaim({
    identity, height: 1, blockHash: "h", publicKey: pub, signature: `sig:${msg}`, chainId: null,
  }), (e) => e.code === "REWARD_CLAIM_SIGNATURE_REQUIRED");
});

test("B50 security: null signature rejected", async () => {
  const s = new RewardClaimStore({});
  const { pub, identity, verify } = keys();
  assert.rejects(async () => await s.recordClaim({
    identity, height: 1, blockHash: "h", publicKey: pub, signature: null, chainId: null, verifyHybrid: verify,
  }), (e) => e.code === "REWARD_CLAIM_SIGNATURE_REQUIRED");
});

test("B50 security: empty signature rejected", async () => {
  const s = new RewardClaimStore({});
  const { pub, identity, verify } = keys();
  assert.rejects(async () => await s.recordClaim({
    identity, height: 1, blockHash: "h", publicKey: pub, signature: "", chainId: null, verifyHybrid: verify,
  }), (e) => e.code === "REWARD_CLAIM_SIGNATURE_REQUIRED");
});

test("B50 security: tampered signature rejected", async () => {
  const s = new RewardClaimStore({});
  const { pub, identity, verify } = keys();
  assert.rejects(async () => await s.recordClaim({
    identity, height: 2, blockHash: "h2", publicKey: pub, signature: "sig:tampered", chainId: null, verifyHybrid: verify,
  }), (e) => e.code === "REWARD_CLAIM_SIGNATURE_INVALID");
});

test("B50 security: wrong public key rejected (identity mismatch)", async () => {
  const s = new RewardClaimStore({});
  const { identity, verify } = keys();
  assert.rejects(async () => await s.recordClaim({
    identity, height: 3, blockHash: "h3", publicKey: "pubkey-B", signature: "sig:x", chainId: null, verifyHybrid: verify,
  }), (e) => e.code === "REWARD_CLAIM_IDENTITY_MISMATCH");
});

test("B50 security: signature replay across height rejected", async () => {
  const s = new RewardClaimStore({});
  const { pub, identity } = keys();
  // verifier accepts the same sig token regardless of message, isolating the replay check
  const verify = (pk, msg, sig) => pk === pub && sig === "replaysig";
  const sig = "replaysig";
  await s.recordClaim({ identity, height: 4, blockHash: "h4", publicKey: pub, signature: sig, chainId: null, verifyHybrid: verify });
  assert.rejects(async () => await s.recordClaim({
    identity, height: 5, blockHash: "h5", publicKey: pub, signature: sig, chainId: null, verifyHybrid: verify,
  }), (e) => e.code === "REWARD_CLAIM_REPLAY");
});

test("B50 security: signature from another chainId rejected", async () => {
  const s = new RewardClaimStore({});
  const { pub, identity, verify } = keys();
  // signature bound to chainId "A"; presenting for chainId "B" must fail verification
  const msgA = `A:6:h6:reward-claim`;
  const sigA = `sig:${msgA}`;
  assert.rejects(async () => await s.recordClaim({
    identity, height: 6, blockHash: "h6", publicKey: pub, signature: sigA, chainId: "B", verifyHybrid: verify,
  }), (e) => e.code === "REWARD_CLAIM_SIGNATURE_INVALID");
});

test("B50 security: half signature (downgrade) rejected", async () => {
  const s = new RewardClaimStore({});
  const { pub, identity } = keys();
  // verifier that requires both halves: returns false for incomplete
  const verify = (pk, msg, sig) => {
    if (typeof sig !== "string" || !sig.includes("|")) return false;
    const [a, b] = sig.split("|");
    return pk === pub && a === `ed:${msg}` && b === `ml:${msg}`;
  };
  assert.rejects(async () => await s.recordClaim({
    identity, height: 7, blockHash: "h7", publicKey: pub, signature: "ed:only", chainId: null, verifyHybrid: verify,
  }), (e) => e.code === "REWARD_CLAIM_SIGNATURE_INVALID");
});

test("B50 security: unsupported suite/version rejected by verifier", async () => {
  const s = new RewardClaimStore({});
  const { pub, identity } = keys();
  const verify = (pk, msg, sig, suite) => suite === "hybrid-v1" && pk === pub && sig === `sig:${msg}`;
  // store calls verifyHybrid(pk, msg, sig) without suite; passing suite via closure must fail
  assert.rejects(async () => await s.recordClaim({
    identity, height: 8, blockHash: "h8", publicKey: pub, signature: `sig::8:h8:reward-claim`, chainId: null,
    verifyHybrid: (pk, msg, sig) => verify(pk, msg, sig, "weak-suite"),
  }), (e) => e.code === "REWARD_CLAIM_SIGNATURE_INVALID");
});

test("B50 security: restart preserves replay protection", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "b50rc-"));
  const file = path.join(dir, "claims.jsonl");
  const { pub, identity } = keys();
  const verify = (pk, msg, sig) => pk === pub && sig === "replaysig";
  const sig = "replaysig";
  const s1 = new RewardClaimStore({ filePath: file });
  await s1.recordClaim({ identity, height: 9, blockHash: "h9", publicKey: pub, signature: sig, chainId: null, verifyHybrid: verify });
  const s2 = new RewardClaimStore({ filePath: file });
  assert.rejects(async () => await s2.recordClaim({
    identity, height: 10, blockHash: "h10", publicKey: pub, signature: sig, chainId: null, verifyHybrid: verify,
  }), (e) => e.code === "REWARD_CLAIM_REPLAY");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("B50 security: concurrent duplicate claims (same key) rejected", async () => {
  const s = new RewardClaimStore({});
  const { pub, identity, verify } = keys();
  const msg = `:11:h11:reward-claim`;
  const sig = `sig:${msg}`;
  await s.recordClaim({ identity, height: 11, blockHash: "h11", publicKey: pub, signature: sig, chainId: null, verifyHybrid: verify });
  assert.rejects(async () => await s.recordClaim({
    identity, height: 11, blockHash: "h11", publicKey: pub, signature: sig, chainId: null, verifyHybrid: verify,
  }), (e) => e.code === "REWARD_SECURITY_DUPLICATE_CREDIT");
});

test("B50 security: tampered ledger line ignored on load (no crash)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "b50rc2-"));
  const file = path.join(dir, "claims.jsonl");
  fs.writeFileSync(file, "not json\n{\"type\":\"claim\",\"identity\":\"x\",\"height\":1,\"blockHash\":\"h\",\"claimedAt\":1}\n");
  const s = new RewardClaimStore({ filePath: file });
  // corrupt first line is quarantined; tail claim still loads
  assert.equal(s.stats().claims, 1);
  assert.ok(s.loadErrors.length >= 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("B50 security: atomic write leaves file intact on rename failure (cross-platform)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "b50crash-"));
  const file = path.join(dir, "claims.jsonl");
  const { RewardClaimStore: RCS } = await import("../../node/reward-claim-store.js");
  const { identityFromPublicKey } = await import("../../node/reward-claim-store.js");
  const s1 = new RCS({ filePath: file });
  const pub = "pubkey-A";
  const identity = identityFromPublicKey(pub);
  const verify = (pk, msg, sig) => pk === pub && sig === "replaysig";
  await s1.recordClaim({ identity, height: 1, blockHash: "h", publicKey: pub, signature: "replaysig", chainId: null, verifyHybrid: verify });
  const before = fs.readFileSync(file);

  const failingFs = new Proxy(fs, {
    get(target, prop) {
      if (prop === "renameSync") {
        return () => {
          const err = new Error("rename failed");
          err.code = "EACCES";
          throw err;
        };
      }
      const value = target[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const s2 = new RCS({ filePath: file, fs: failingFs });
  assert.equal(s2.stats().claims, 1);

  let threw = false;
  try {
    await s2.recordClaim({
      identity,
      height: 2,
      blockHash: "h2",
      publicKey: pub,
      signature: "replaysig2",
      chainId: null,
      verifyHybrid: (pk, msg, sig) => pk === pub && sig === "replaysig2",
    });
  } catch (e) {
    threw = true;
    assert.equal(e.code, "EACCES");
  }
  assert.equal(threw, true);

  const after = fs.readFileSync(file);
  assert.equal(Buffer.isBuffer(before) && Buffer.isBuffer(after), true);
  assert.equal(before.equals(after), true);

  const s3 = new RCS({ filePath: file });
  assert.equal(s3.stats().claims, 1);

  const leftovers = fs.readdirSync(dir).filter((name) => name.includes(".tmp-"));
  assert.deepEqual(leftovers, []);

  fs.rmSync(dir, { recursive: true, force: true });
});

test("B50 security: injected fs supports successful atomic write and reload", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "b50inj-"));
  const file = path.join(dir, "claims.jsonl");
  const { RewardClaimStore: RCS } = await import("../../node/reward-claim-store.js");
  const { identityFromPublicKey } = await import("../../node/reward-claim-store.js");

  const forwardingFs = new Proxy(fs, {
    get(target, prop) {
      const value = target[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const s1 = new RCS({ filePath: file, fs: forwardingFs });
  const pub = "pubkey-A";
  const identity = identityFromPublicKey(pub);
  const verify = (pk, msg, sig) => pk === pub && sig === "replaysig";
  const record = await s1.recordClaim({
    identity,
    height: 1,
    blockHash: "h",
    publicKey: pub,
    signature: "replaysig",
    chainId: null,
    verifyHybrid: verify,
  });
  assert.equal(record.height, 1);

  const s2 = new RCS({ filePath: file, fs: forwardingFs });
  assert.equal(s2.stats().claims, 1);

  fs.rmSync(dir, { recursive: true, force: true });
});
