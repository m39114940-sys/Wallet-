import { test } from "node:test";
import assert from "node:assert/strict";
import { createAccount, importSigningKey, signTransfer, verifyTransferSignature, toHex, transferMessage } from "../js/signing.js";
import { createMlDsa65Provider } from "../chain/pqc/provider.js";
import { signTransferPqc, verifyTransferPqc } from "../node/hybrid-transfer-signing.js";

const provider = createMlDsa65Provider();
const pqcSeed = new Uint8Array(32).fill(9);
const pqcKeyPair = provider.keygen(pqcSeed);

async function makeSigned(enabled) {
  const account = await createAccount();
  const signingKey = await importSigningKey(account.privateKeyDer);
  const fields = { chainId: "test-chain", from: account.address, to: "snn1" + "0".repeat(40), units: "1000", nonce: 0 };
  const signature = await signTransfer(signingKey, fields);
  const pqcSignature = enabled ? signTransferPqc(pqcKeyPair.secretKey, transferMessage(fields)) : undefined;
  return { account, fields, signature, pqcSignature };
}

test("B44: legacy Ed25519-only signature is accepted when the flag is off", async () => {
  const { account, fields, signature } = await makeSigned(false);
  const result = await verifyTransferSignature({
    ...fields,
    publicKey: toHex(account.publicKey),
    signature,
    enabled: false,
  });
  assert.equal(result.ok, true);
});

test("B44: missing PQC signature is rejected when the flag is on", async () => {
  const { account, fields, signature } = await makeSigned(false);
  const result = await verifyTransferSignature({
    ...fields,
    publicKey: toHex(account.publicKey),
    signature,
    enabled: true,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "PQC_SIGNATURE_REQUIRED");
});

test("B44: forged PQC signature is rejected when the flag is on", async () => {
  const { account, fields, signature, pqcSignature } = await makeSigned(true);
  const forged = pqcSignature.slice(0, -2) + (pqcSignature.endsWith("00") ? "01" : "00");
  const result = await verifyTransferSignature({
    ...fields,
    publicKey: toHex(account.publicKey),
    signature,
    pqcPublicKey: toHex(pqcKeyPair.publicKey),
    pqcSignature: forged,
    enabled: true,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "BAD_PQC_SIGNATURE");
});

test("B44: valid hybrid signature is accepted when the flag is on", async () => {
  const { account, fields, signature, pqcSignature } = await makeSigned(true);
  const result = await verifyTransferSignature({
    ...fields,
    publicKey: toHex(account.publicKey),
    signature,
    pqcPublicKey: toHex(pqcKeyPair.publicKey),
    pqcSignature,
    enabled: true,
  });
  assert.equal(result.ok, true);
});

test("B44: node helper rejects a forged PQC signature", () => {
  const fields = { chainId: "test-chain", from: "snn1" + "0".repeat(40), to: "snn1" + "1".repeat(40), units: "1000", nonce: 0 };
  const message = transferMessage(fields);
  const signature = signTransferPqc(pqcKeyPair.secretKey, message);
  const forged = signature.slice(0, -2) + (signature.endsWith("00") ? "01" : "00");
  assert.equal(verifyTransferPqc(toHex(pqcKeyPair.publicKey), message, forged), false);
  assert.equal(verifyTransferPqc(toHex(pqcKeyPair.publicKey), message, signature), true);
});
