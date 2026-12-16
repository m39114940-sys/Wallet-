import { createHash, webcrypto } from "node:crypto";
import { computeHybridKeyId } from "../node/hybrid-key-id.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeHybridConsensusPayload } from "../node/hybrid-validator-envelope.js";
import {
  encodeHybridSignatureEnvelope,
  ED25519_SIGNATURE_BYTES,
  MLDSA65_SIGNATURE_BYTES,
} from "../node/hybrid-signature-envelope.js";
import {
  ED25519_PUBLIC_KEY_BYTES,
  HYBRID_MLDSA_CONTEXT,
  MLDSA65_PUBLIC_KEY_BYTES,
  verifyHybridSignatureEnvelope,
} from "../node/hybrid-signature-verifier.js";

const supportsNativeMlDsa = (() => {
  const [major, minor] = process.versions.node.split(".").map(Number);
  return major > 24 || (major === 24 && minor >= 8);
})();

test("real Ed25519 and ML-DSA-65 signatures verify over identical canonical bytes", {
  skip: !supportsNativeMlDsa && "Node.js 24.8.0+ required for ML-DSA-65 context support",
}, async () => {
  const payload = encodeHybridConsensusPayload({
    chainId: "snn-hybrid-test",
    protocolVersion: 1,
    operation: "prevote",
    validatorId: "a".repeat(64),
    height: 12,
    round: 3,
    targetHash: "b".repeat(64),
  });
  const edPair = await webcrypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const mlPair = await webcrypto.subtle.generateKey({ name: "ML-DSA-65" }, true, ["sign", "verify"]);
  const [edPublic, mlPublic] = await Promise.all([
    webcrypto.subtle.exportKey("raw", edPair.publicKey),
    webcrypto.subtle.exportKey("raw-public", mlPair.publicKey),
  ]);
  const edPublicKey = Buffer.from(edPublic);
  const mlPublicKey = Buffer.from(mlPublic);
  assert.equal(edPublicKey.length, ED25519_PUBLIC_KEY_BYTES);
  assert.equal(mlPublicKey.length, MLDSA65_PUBLIC_KEY_BYTES);

  const [edSignature, mlSignature] = await Promise.all([
    webcrypto.subtle.sign("Ed25519", edPair.privateKey, payload),
    webcrypto.subtle.sign(
      { name: "ML-DSA-65", context: HYBRID_MLDSA_CONTEXT },
      mlPair.privateKey,
      payload,
    ),
  ]);
  assert.equal(Buffer.from(edSignature).length, ED25519_SIGNATURE_BYTES);
  assert.equal(Buffer.from(mlSignature).length, MLDSA65_SIGNATURE_BYTES);

  const envelope = encodeHybridSignatureEnvelope({
    payload,
    ed25519KeyId: computeHybridKeyId("ed25519", edPublicKey),
    ed25519Signature: Buffer.from(edSignature),
    mldsa65KeyId: computeHybridKeyId("mldsa65", mlPublicKey),
    mldsa65Signature: Buffer.from(mlSignature),
  });
  const args = { envelope, ed25519PublicKey: edPublicKey, mldsa65PublicKey: mlPublicKey };
  assert.equal(await verifyHybridSignatureEnvelope(args), true);

  const changedPayload = encodeHybridConsensusPayload({
    chainId: "snn-hybrid-test",
    protocolVersion: 1,
    operation: "prevote",
    validatorId: "a".repeat(64),
    height: 12,
    round: 4,
    targetHash: "b".repeat(64),
  });
  const changedPayloadEnvelope = encodeHybridSignatureEnvelope({
    payload: changedPayload,
    ed25519KeyId: computeHybridKeyId("ed25519", edPublicKey),
    ed25519Signature: Buffer.from(edSignature),
    mldsa65KeyId: computeHybridKeyId("mldsa65", mlPublicKey),
    mldsa65Signature: Buffer.from(mlSignature),
  });
  assert.equal(await verifyHybridSignatureEnvelope({ ...args, envelope: changedPayloadEnvelope }), false);

  const badEdEnvelope = encodeHybridSignatureEnvelope({
    payload,
    ed25519KeyId: computeHybridKeyId("ed25519", edPublicKey),
    ed25519Signature: Buffer.alloc(ED25519_SIGNATURE_BYTES),
    mldsa65KeyId: computeHybridKeyId("mldsa65", mlPublicKey),
    mldsa65Signature: Buffer.from(mlSignature),
  });
  assert.equal(await verifyHybridSignatureEnvelope({ ...args, envelope: badEdEnvelope }), false);

  const badMlEnvelope = encodeHybridSignatureEnvelope({
    payload,
    ed25519KeyId: computeHybridKeyId("ed25519", edPublicKey),
    ed25519Signature: Buffer.from(edSignature),
    mldsa65KeyId: computeHybridKeyId("mldsa65", mlPublicKey),
    mldsa65Signature: Buffer.alloc(MLDSA65_SIGNATURE_BYTES),
  });
  assert.equal(await verifyHybridSignatureEnvelope({ ...args, envelope: badMlEnvelope }), false);

  const wrongEdKey = await webcrypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const wrongEdPublic = Buffer.from(await webcrypto.subtle.exportKey("raw", wrongEdKey.publicKey));
  assert.equal(await verifyHybridSignatureEnvelope({ ...args, ed25519PublicKey: wrongEdPublic }), false);
  assert.equal(await verifyHybridSignatureEnvelope({ ...args, mldsa65PublicKey: Buffer.alloc(31) }), false);
});

test("prototype identifier SHA-256(raw key) is rejected under framing v1", {
  skip: !supportsNativeMlDsa && "Node.js 24.8.0+ required for ML-DSA-65 context support",
}, async () => {
  const payload = encodeHybridConsensusPayload({
    chainId: "snn-hybrid-test",
    protocolVersion: 1,
    operation: "prevote",
    validatorId: "a".repeat(64),
    height: 12,
    round: 3,
    targetHash: "b".repeat(64),
  });
  const edPair = await webcrypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const mlPair = await webcrypto.subtle.generateKey({ name: "ML-DSA-65" }, true, ["sign", "verify"]);
  const edPublicKey = Buffer.from(await webcrypto.subtle.exportKey("raw", edPair.publicKey));
  const mlPublicKey = Buffer.from(await webcrypto.subtle.exportKey("raw-public", mlPair.publicKey));
  const edSignature = Buffer.from(await webcrypto.subtle.sign("Ed25519", edPair.privateKey, payload));
  const mlSignature = Buffer.from(await webcrypto.subtle.sign(
    { name: "ML-DSA-65", context: HYBRID_MLDSA_CONTEXT }, mlPair.privateKey, payload,
  ));
  const envelope = encodeHybridSignatureEnvelope({
    payload,
    ed25519KeyId: createHash("sha256").update(edPublicKey).digest("hex"),
    ed25519Signature: edSignature,
    mldsa65KeyId: createHash("sha256").update(mlPublicKey).digest("hex"),
    mldsa65Signature: mlSignature,
  });
  assert.equal(await verifyHybridSignatureEnvelope({ envelope, ed25519PublicKey: edPublicKey, mldsa65PublicKey: mlPublicKey }), false);
});

test("verifier fails closed for hostile object accessors and proxies", async () => {
  const hostileGetter = {
    get envelope() { throw new Error("untrusted getter"); },
    ed25519PublicKey: Buffer.alloc(ED25519_PUBLIC_KEY_BYTES),
    mldsa65PublicKey: Buffer.alloc(MLDSA65_PUBLIC_KEY_BYTES),
  };
  assert.equal(await verifyHybridSignatureEnvelope(hostileGetter), false);

  const hostileProxy = new Proxy({}, {
    ownKeys() { throw new Error("untrusted proxy"); },
  });
  assert.equal(await verifyHybridSignatureEnvelope(hostileProxy), false);
});
