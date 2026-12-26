import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createHybridSigner } from "../node/hybrid-signer.js";
import { encodeHybridConsensusPayload } from "../node/hybrid-validator-envelope.js";
import { verifyHybridSignatureEnvelope } from "../node/hybrid-signature-verifier.js";
import { Pkcs11KeyProvider } from "../node/key-provider-pkcs11.js";

const supportsNativeMlDsa = (() => {
  const [major, minor] = process.versions.node.split(".").map(Number);
  return major > 24 || (major === 24 && minor >= 8);
})();

test("B31: hybrid signer emits a verifying envelope", { skip: !supportsNativeMlDsa }, async () => {
  const payload = encodeHybridConsensusPayload({
    chainId: "snn-b31",
    protocolVersion: 1,
    operation: "prevote",
    validatorId: "a".repeat(64),
    height: 7,
    round: 1,
    targetHash: "b".repeat(64),
  });
  const signer = createHybridSigner({
    ed25519Seed: "11".repeat(32),
    mldsaSeed: new Uint8Array(32).fill(7),
  });
  const envelope = await signer.sign(payload);
  assert.equal(envelope.length > 0, true);
  const ok = await signer.verify(envelope, signer.getEd25519PublicKey(), signer.getMlDsaPublicKey());
  assert.equal(ok, true);
});

test("B31: tampering either half is rejected", { skip: !supportsNativeMlDsa }, async () => {
  const payload = encodeHybridConsensusPayload({
    chainId: "snn-b31",
    protocolVersion: 1,
    operation: "prevote",
    validatorId: "a".repeat(64),
    height: 7,
    round: 1,
    targetHash: "b".repeat(64),
  });
  const signer = createHybridSigner({
    ed25519Seed: "11".repeat(32),
    mldsaSeed: new Uint8Array(32).fill(7),
  });
  const envelope = await signer.sign(payload);
  const tampered = Buffer.from(envelope);
  tampered[tampered.length - 1] ^= 1;
  const edPub = Buffer.from(signer.getEd25519PublicKey(), "hex");
  const mlPub = signer.getMlDsaPublicKey();
  const ok = await verifyHybridSignatureEnvelope({
    envelope: tampered,
    ed25519PublicKey: edPub,
    mldsa65PublicKey: mlPub,
  });
  assert.equal(ok, false);
});

test("B31: conflicting tuple is rejected", { skip: !supportsNativeMlDsa }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-b31-"));
  try {
    const signer = createHybridSigner({
      ed25519Seed: "11".repeat(32),
      mldsaSeed: new Uint8Array(32).fill(7),
      dataDir: dir,
      chainId: "snn-b31",
      validatorId: "a".repeat(64),
    });
    const payloadA = encodeHybridConsensusPayload({
      chainId: "snn-b31",
      protocolVersion: 1,
      operation: "prevote",
      validatorId: "a".repeat(64),
      height: 7,
      round: 1,
      targetHash: "b".repeat(64),
    });
    const payloadB = encodeHybridConsensusPayload({
      chainId: "snn-b31",
      protocolVersion: 1,
      operation: "prevote",
      validatorId: "a".repeat(64),
      height: 7,
      round: 1,
      targetHash: "c".repeat(64),
    });
    await signer.sign({ chainId: "snn-b31", protocolVersion: 1, validatorId: "a".repeat(64), height: 7, round: 1, operation: "prevote", targetHash: "b".repeat(64) });
    await assert.rejects(signer.sign({ chainId: "snn-b31", protocolVersion: 1, validatorId: "a".repeat(64), height: 7, round: 1, operation: "prevote", targetHash: "c".repeat(64) }), (err) => err.code === "HYBRID_SIGNER_CONFLICT");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B31: pkcs11 adapter signs and fails closed", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ type: "spki", format: "der" });
  const pubHex = spki.subarray(12).toString("hex");
  const mod = {
    C_Initialize() { return 0; },
    C_OpenSession() { return 7; },
    C_Login(s, u, pin) { if (pin !== "pin") throw new Error("bad pin"); return 0; },
    C_FindObjects() { return [1]; },
    C_GetAttributeValue() { return [{ value: Buffer.from(pubHex, "hex") }]; },
    C_SignInit() { return 0; },
    C_Sign(s, data) { return new Uint8Array(cryptoSign(null, Buffer.from(data), privateKey)); },
  };
  const provider = new Pkcs11KeyProvider({ module: mod, pin: "pin", keyLabel: "k" });
  assert.equal(provider.publicKey, pubHex);
  const digest = new Uint8Array(32).fill(3);
  const sig = await provider.sign(digest);
  assert.equal(sig.length, 64);
  assert.equal(provider.health().ok, true);
  assert.equal(provider.mlDsaSupported, false);

  const bad = new Pkcs11KeyProvider({ module: mod, pin: "wrong" });
  assert.equal(bad.health().ok, false);
  await assert.rejects(bad.sign(digest), (err) => err.code === "HSM_UNAVAILABLE");
});
