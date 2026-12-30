import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { execFileSync } from "node:child_process";
import { encodeHybridConsensusPayload } from "../../node/hybrid-validator-envelope.js";
import { encodeHybridSignatureEnvelope } from "../../node/hybrid-signature-envelope.js";
import { verifyHybridSignatureEnvelope } from "../../node/hybrid-signature-verifier.js";

const supportsNativeMlDsa = (() => {
  const [major, minor] = process.versions.node.split(".").map(Number);
  return major > 24 || (major === 24 && minor >= 8);
})();

test("B95: invalid ML-DSA signature rejected", { skip: !supportsNativeMlDsa }, async () => {
  const payload = encodeHybridConsensusPayload({ chainId: "snn-hybrid-test", protocolVersion: 1, operation: "prevote", validatorId: "a".repeat(64), height: 12, round: 3, targetHash: "b".repeat(64) });
  const edPair = await webcrypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const mlPair = await webcrypto.subtle.generateKey({ name: "ML-DSA-65" }, true, ["sign", "verify"]);
  const [edPublic, mlPublic] = await Promise.all([webcrypto.subtle.exportKey("raw", edPair.publicKey), webcrypto.subtle.exportKey("raw-public", mlPair.publicKey)]);
  const edPublicKey = Buffer.from(edPublic); const mlPublicKey = Buffer.from(mlPublic);
  const [edSignature, mlSignature] = await Promise.all([webcrypto.subtle.sign("Ed25519", edPair.privateKey, payload), webcrypto.subtle.sign({ name: "ML-DSA-65", context: Buffer.from("SNN-CONSENSUS-HYBRID-v1","ascii") }, mlPair.privateKey, payload)]);
  const badMl = Buffer.from(mlSignature); badMl[0] ^= 1;
  const envelope = encodeHybridSignatureEnvelope({ payload, ed25519KeyId: createHash("sha256").update(edPublicKey).digest("hex"), ed25519Signature: Buffer.from(edSignature), mldsa65KeyId: createHash("sha256").update(mlPublicKey).digest("hex"), mldsa65Signature: badMl });
  const ok = await verifyHybridSignatureEnvelope({ envelope, ed25519PublicKey: edPublicKey, mldsa65PublicKey: mlPublicKey });
  assert.equal(ok, false);
});

test("B95: tampered Ed25519 rejected", { skip: !supportsNativeMlDsa }, async () => {
  const payload = encodeHybridConsensusPayload({ chainId: "snn-hybrid-test", protocolVersion: 1, operation: "prevote", validatorId: "a".repeat(64), height: 12, round: 3, targetHash: "b".repeat(64) });
  const edPair = await webcrypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const mlPair = await webcrypto.subtle.generateKey({ name: "ML-DSA-65" }, true, ["sign", "verify"]);
  const [edPublic, mlPublic] = await Promise.all([webcrypto.subtle.exportKey("raw", edPair.publicKey), webcrypto.subtle.exportKey("raw-public", mlPair.publicKey)]);
  const edPublicKey = Buffer.from(edPublic); const mlPublicKey = Buffer.from(mlPublic);
  const [edSignature, mlSignature] = await Promise.all([webcrypto.subtle.sign("Ed25519", edPair.privateKey, payload), webcrypto.subtle.sign({ name: "ML-DSA-65", context: Buffer.from("SNN-CONSENSUS-HYBRID-v1","ascii") }, mlPair.privateKey, payload)]);
  const badEd = Buffer.from(edSignature); badEd[0] ^= 1;
  const envelope = encodeHybridSignatureEnvelope({ payload, ed25519KeyId: createHash("sha256").update(edPublicKey).digest("hex"), ed25519Signature: badEd, mldsa65KeyId: createHash("sha256").update(mlPublicKey).digest("hex"), mldsa65Signature: Buffer.from(mlSignature) });
  const ok = await verifyHybridSignatureEnvelope({ envelope, ed25519PublicKey: edPublicKey, mldsa65PublicKey: mlPublicKey });
  assert.equal(ok, false);
});

test("B95: audit matrix passes", () => {
  const out = execFileSync("node", ["scripts/audit-hybrid-coverage.mjs"], { encoding: "utf8" });
  const report = JSON.parse(out);
  assert.equal(report.ok, true);
  assert.equal(report.missing.length, 0);
});

test("B95: no downgrade (Ed25519 only fails)", { skip: !supportsNativeMlDsa }, async () => {
  // Passing mismatched ML-DSA public key simulates downgrade/invalid second half.
  const payload = encodeHybridConsensusPayload({ chainId: "snn-hybrid-test", protocolVersion: 1, operation: "prevote", validatorId: "a".repeat(64), height: 12, round: 3, targetHash: "b".repeat(64) });
  const edPair = await webcrypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const mlPair = await webcrypto.subtle.generateKey({ name: "ML-DSA-65" }, true, ["sign", "verify"]);
  const [edPublic, mlPublic] = await Promise.all([webcrypto.subtle.exportKey("raw", edPair.publicKey), webcrypto.subtle.exportKey("raw-public", mlPair.publicKey)]);
  const edPublicKey = Buffer.from(edPublic); const mlPublicKey = Buffer.from(mlPublic);
  const [edSignature, mlSignature] = await Promise.all([webcrypto.subtle.sign("Ed25519", edPair.privateKey, payload), webcrypto.subtle.sign({ name: "ML-DSA-65", context: Buffer.from("SNN-CONSENSUS-HYBRID-v1","ascii") }, mlPair.privateKey, payload)]);
  const otherMlPair = await webcrypto.subtle.generateKey({ name: "ML-DSA-65" }, true, ["sign", "verify"]);
  const otherMlPublic = Buffer.from(await webcrypto.subtle.exportKey("raw-public", otherMlPair.publicKey));
  const envelope = encodeHybridSignatureEnvelope({ payload, ed25519KeyId: createHash("sha256").update(edPublicKey).digest("hex"), ed25519Signature: Buffer.from(edSignature), mldsa65KeyId: createHash("sha256").update(mlPublicKey).digest("hex"), mldsa65Signature: Buffer.from(mlSignature) });
  const ok = await verifyHybridSignatureEnvelope({ envelope, ed25519PublicKey: edPublicKey, mldsa65PublicKey: otherMlPublic });
  assert.equal(ok, false);
});