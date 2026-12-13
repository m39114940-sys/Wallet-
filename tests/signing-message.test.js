// Transfer signing message: valid transfers verify, and every field is checked before it joins the
// "|"-delimited message, so no two different transfers can produce the same signed bytes.
import assert from "node:assert/strict";
import test from "node:test";

import {
  createAccount,
  importSigningKey,
  signTransfer,
  transferMessage,
  verifyTransferSignature,
} from "../js/signing.js";

const CHAIN = "snn-testnet";

async function signedFixture(overrides = {}) {
  const account = await createAccount();
  const signingKey = await importSigningKey(account.privateKeyDer);
  const to = overrides.to ?? "snn1" + "ab".repeat(20);
  const fields = { chainId: CHAIN, from: account.address, to, units: "5000000", nonce: 0, ...overrides.fields };
  const signature = await signTransfer(signingKey, fields);
  return {
    fields,
    input: {
      ...fields,
      publicKey: [...account.publicKey].map((b) => b.toString(16).padStart(2, "0")).join(""),
      signature,
    },
  };
}

test("a correctly signed transfer verifies", async () => {
  const { input } = await signedFixture();
  const verdict = await verifyTransferSignature(input);
  assert.equal(verdict.ok, true, verdict.message);
});

test("changing the amount, recipient or nonce breaks the signature", async () => {
  const { input } = await signedFixture();
  for (const change of [{ units: "5000001" }, { to: "snn1" + "cd".repeat(20) }, { nonce: 1 }]) {
    const verdict = await verifyTransferSignature({ ...input, ...change });
    assert.equal(verdict.ok, false, JSON.stringify(change));
  }
});

test("a chain ID containing the delimiter is refused, so fields cannot shift across the boundary", () => {
  assert.throws(
    () => transferMessage({ chainId: "a|b", from: "snn1" + "00".repeat(20), to: "snn1" + "11".repeat(20), units: "1", nonce: 0 }),
    /معرّف الشبكة/,
  );
});

test("a malformed address or non-decimal amount is refused", async () => {
  const good = "snn1" + "00".repeat(20);
  assert.throws(() => transferMessage({ chainId: CHAIN, from: "snn1|x", to: good, units: "1", nonce: 0 }), /المرسل/);
  assert.throws(() => transferMessage({ chainId: CHAIN, from: good, to: "snn1" + "AB".repeat(20), units: "1", nonce: 0 }), /المستلم/);
  assert.throws(() => transferMessage({ chainId: CHAIN, from: good, to: good, units: "1.5", nonce: 0 }), /المبلغ/);
  assert.throws(() => transferMessage({ chainId: CHAIN, from: good, to: good, units: "01", nonce: 0 }), /المبلغ/);
});

test("verification reports a malformed field as a failed verdict instead of throwing", async () => {
  const { input } = await signedFixture();
  const verdict = await verifyTransferSignature({ ...input, chainId: "bad|chain" });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.code, "BAD_SIGNATURE");
});

test("the canonical message for valid fields is unchanged", () => {
  const from = "snn1" + "00".repeat(20);
  const to = "snn1" + "11".repeat(20);
  const bytes = transferMessage({ chainId: CHAIN, from, to, units: "42", nonce: 7 });
  assert.equal(new TextDecoder().decode(bytes), ["SNN-TX-v2", CHAIN, from, to, "42", "7"].join("|"));
});
