import { test } from "node:test";
import assert from "node:assert/strict";
import { signTransfer, verifyTransferSignature } from "../../js/signing.js";

test("B49 crypto: transfer signature bound to chainId (cross-chain replay rejected)", async () => {
  // Generate a keypair via WebCrypto.
  const subtle = globalThis.crypto.subtle;
  const kp = await subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const pubRaw = new Uint8Array(await subtle.exportKey("raw", kp.publicKey));
  const pubHex = Buffer.from(pubRaw).toString("hex");
  // derive address
  const { addressFromPublicKey } = await import("../../js/signing.js");
  const from = await addressFromPublicKey(pubRaw);
  const to = "snn1" + "0".repeat(38);
  const units = "1000";
  const nonce = 0;
  const sig = await signTransfer(kp.privateKey, { chainId: "chain-A", from, to, units, nonce });
  const res = await verifyTransferSignature({
    chainId: "chain-B", from, to, units, nonce,
    publicKey: pubHex, signature: sig,
  });
  assert.equal(res.ok, false);
});

test("B49 crypto: same-chain signature verifies", async () => {
  const subtle = globalThis.crypto.subtle;
  const kp = await subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const pubRaw = new Uint8Array(await subtle.exportKey("raw", kp.publicKey));
  const pubHex = Buffer.from(pubRaw).toString("hex");
  const { addressFromPublicKey } = await import("../../js/signing.js");
  const from = await addressFromPublicKey(pubRaw);
  const to = "snn1" + "0".repeat(38);
  const units = "1000";
  const nonce = 0;
  const sig = await signTransfer(kp.privateKey, { chainId: "chain-A", from, to, units, nonce });
  const res = await verifyTransferSignature({
    chainId: "chain-A", from, to, units, nonce,
    publicKey: pubHex, signature: sig,
  });
  assert.equal(res.ok, true);
});
