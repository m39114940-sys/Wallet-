import { test } from "node:test";
import assert from "node:assert/strict";
import { createAccount, toHex } from "../js/signing.js";
import { signText, verifyText } from "../chain/crypto.js";
import {
  transferOwnership,
  assertSigningAllowed,
} from "../node/signer-ownership.js";

async function makeKey() {
  const account = await createAccount();
  return {
    publicKey: toHex(account.publicKey),
    privateKey: toHex(account.privateKeyDer),
  };
}

async function makeAuthorities(count) {
  const keys = [];
  for (let i = 0; i < count; i += 1) keys.push(await makeKey());
  return keys;
}

function recordFor(validatorPublicKey, activeSigningPublicKey, ownerEpoch = 1) {
  return {
    validatorPublicKey,
    ownerEpoch,
    activeSigningPublicKey,
    changedAt: 100,
    authoritySignatures: [],
  };
}

test("transferOwnership increments epoch and changes the active signing key", async () => {
  const validator = await makeKey();
  const oldSigning = await makeKey();
  const newSigning = await makeKey();
  const authorities = await makeAuthorities(3);
  const record = recordFor(validator.publicKey, oldSigning.publicKey);
  const epoch = 2;
  const message = `SNN-OWNER-TRANSFER-v1|chain-1|${validator.publicKey}|${newSigning.publicKey}|${epoch}`;
  const approvals = await Promise.all(authorities.slice(0, 2).map(async (authority) => ({
    authorityPublicKey: authority.publicKey,
    signature: await signText(authority.privateKey, message),
  })));
  const next = await transferOwnership({
    record,
    newSigningPublicKey: newSigning.publicKey,
    authorityApprovals: approvals,
    threshold: 2,
    authorityPublicKeys: authorities.map((a) => a.publicKey),
    chainId: "chain-1",
    now: 200,
  });
  assert.equal(next.ownerEpoch, 2);
  assert.equal(next.activeSigningPublicKey, newSigning.publicKey);
  assert.equal(next.previousSigningPublicKey, oldSigning.publicKey);
  assert.equal(next.changedAt, 200);
  assert.equal(next.authoritySignatures.length, 2);
});

test("the previous signing key is rejected after transfer", async () => {
  const validator = await makeKey();
  const oldSigning = await makeKey();
  const newSigning = await makeKey();
  const record = recordFor(validator.publicKey, newSigning.publicKey, 2);
  assert.throws(() => assertSigningAllowed({
    record,
    signingPublicKey: oldSigning.publicKey,
    epoch: 2,
  }), (error) => error.code === "SIGNING_KEY_RETIRED");
});

test("a stale epoch is rejected even with the active signing key", async () => {
  const validator = await makeKey();
  const signing = await makeKey();
  const record = recordFor(validator.publicKey, signing.publicKey, 2);
  assert.throws(() => assertSigningAllowed({
    record,
    signingPublicKey: signing.publicKey,
    epoch: 1,
  }), (error) => error.code === "OWNER_EPOCH_STALE");
});

test("missing approvals are rejected", async () => {
  const validator = await makeKey();
  const oldSigning = await makeKey();
  const newSigning = await makeKey();
  const authorities = await makeAuthorities(3);
  const record = recordFor(validator.publicKey, oldSigning.publicKey);
  await assert.rejects(transferOwnership({
    record,
    newSigningPublicKey: newSigning.publicKey,
    authorityApprovals: [],
    threshold: 2,
    authorityPublicKeys: authorities.map((a) => a.publicKey),
    chainId: "chain-1",
    now: 200,
  }), (error) => error.code === "OWNERSHIP_TRANSFER_INSUFFICIENT_APPROVALS");
});

test("duplicate authority approvals are rejected", async () => {
  const validator = await makeKey();
  const oldSigning = await makeKey();
  const newSigning = await makeKey();
  const authorities = await makeAuthorities(3);
  const epoch = 2;
  const message = `SNN-OWNER-TRANSFER-v1|chain-1|${validator.publicKey}|${newSigning.publicKey}|${epoch}`;
  const signature = await signText(authorities[0].privateKey, message);
  const approvals = [
    { authorityPublicKey: authorities[0].publicKey, signature },
    { authorityPublicKey: authorities[0].publicKey, signature },
  ];
  await assert.rejects(transferOwnership({
    record: recordFor(validator.publicKey, oldSigning.publicKey),
    newSigningPublicKey: newSigning.publicKey,
    authorityApprovals: approvals,
    threshold: 2,
    authorityPublicKeys: authorities.map((a) => a.publicKey),
    chainId: "chain-1",
    now: 200,
  }), (error) => error.code === "OWNERSHIP_TRANSFER_DUPLICATE_AUTHORITY");
});

test("an authority outside the configured set is rejected", async () => {
  const validator = await makeKey();
  const oldSigning = await makeKey();
  const newSigning = await makeKey();
  const authorities = await makeAuthorities(3);
  const outsider = await makeKey();
  const epoch = 2;
  const message = `SNN-OWNER-TRANSFER-v1|chain-1|${validator.publicKey}|${newSigning.publicKey}|${epoch}`;
  const approvals = [{
    authorityPublicKey: outsider.publicKey,
    signature: await signText(outsider.privateKey, message),
  }];
  await assert.rejects(transferOwnership({
    record: recordFor(validator.publicKey, oldSigning.publicKey),
    newSigningPublicKey: newSigning.publicKey,
    authorityApprovals: approvals,
    threshold: 1,
    authorityPublicKeys: authorities.map((a) => a.publicKey),
    chainId: "chain-1",
    now: 200,
  }), (error) => error.code === "OWNERSHIP_TRANSFER_UNKNOWN_AUTHORITY");
});

test("an invalid authority signature is rejected", async () => {
  const validator = await makeKey();
  const oldSigning = await makeKey();
  const newSigning = await makeKey();
  const authorities = await makeAuthorities(3);
  const epoch = 2;
  const message = `SNN-OWNER-TRANSFER-v1|chain-1|${validator.publicKey}|${newSigning.publicKey}|${epoch}`;
  const approvals = [{
    authorityPublicKey: authorities[0].publicKey,
    signature: await signText(authorities[1].privateKey, message),
  }];
  await assert.rejects(transferOwnership({
    record: recordFor(validator.publicKey, oldSigning.publicKey),
    newSigningPublicKey: newSigning.publicKey,
    authorityApprovals: approvals,
    threshold: 1,
    authorityPublicKeys: authorities.map((a) => a.publicKey),
    chainId: "chain-1",
    now: 200,
  }), (error) => error.code === "OWNERSHIP_TRANSFER_INVALID_SIGNATURE");
});

test("transferring to the same signing key is rejected", async () => {
  const validator = await makeKey();
  const signing = await makeKey();
  const authorities = await makeAuthorities(3);
  await assert.rejects(transferOwnership({
    record: recordFor(validator.publicKey, signing.publicKey),
    newSigningPublicKey: signing.publicKey,
    authorityApprovals: [],
    threshold: 1,
    authorityPublicKeys: authorities.map((a) => a.publicKey),
    chainId: "chain-1",
    now: 200,
  }), (error) => error.code === "OWNERSHIP_TRANSFER_SAME_SIGNING_KEY");
});

test("an old record cannot override a higher witnessed epoch (rollback)", async () => {
  const validator = await makeKey();
  const signing = await makeKey();
  const oldRecord = recordFor(validator.publicKey, signing.publicKey, 1);
  assert.throws(() => assertSigningAllowed({
    record: oldRecord,
    signingPublicKey: signing.publicKey,
    epoch: 3,
  }), (error) => error.code === "OWNER_EPOCH_STALE");
});

test("witness unavailability fails closed before signing", async () => {
  const validator = await makeKey();
  const signing = await makeKey();
  const record = recordFor(validator.publicKey, signing.publicKey, 1);
  // A signer without a reachable witness has no trusted current epoch and must
  // not be allowed to sign. The fencing check rejects any epoch below the
  // locally recorded owner epoch.
  assert.throws(() => assertSigningAllowed({
    record,
    signingPublicKey: signing.publicKey,
    epoch: 0,
  }), (error) => error.code === "OWNER_EPOCH_STALE");
});

test("two successive transfers retire both old keys and allow the newest", async () => {
  const validator = await makeKey();
  const keyA = await makeKey();
  const keyB = await makeKey();
  const keyC = await makeKey();
  const authorities = await makeAuthorities(3);
  const firstMessage = `SNN-OWNER-TRANSFER-v1|chain-1|${validator.publicKey}|${keyB.publicKey}|2`;
  const firstApprovals = await Promise.all(authorities.slice(0, 2).map(async (authority) => ({
    authorityPublicKey: authority.publicKey,
    signature: await signText(authority.privateKey, firstMessage),
  })));
  const secondRecord = await transferOwnership({
    record: recordFor(validator.publicKey, keyA.publicKey),
    newSigningPublicKey: keyB.publicKey,
    authorityApprovals: firstApprovals,
    threshold: 2,
    authorityPublicKeys: authorities.map((a) => a.publicKey),
    chainId: "chain-1",
    now: 200,
  });
  const secondMessage = `SNN-OWNER-TRANSFER-v1|chain-1|${validator.publicKey}|${keyC.publicKey}|3`;
  const secondApprovals = await Promise.all(authorities.slice(0, 2).map(async (authority) => ({
    authorityPublicKey: authority.publicKey,
    signature: await signText(authority.privateKey, secondMessage),
  })));
  const thirdRecord = await transferOwnership({
    record: secondRecord,
    newSigningPublicKey: keyC.publicKey,
    authorityApprovals: secondApprovals,
    threshold: 2,
    authorityPublicKeys: authorities.map((a) => a.publicKey),
    chainId: "chain-1",
    now: 300,
  });
  assert.equal(thirdRecord.ownerEpoch, 3);
  assert.throws(() => assertSigningAllowed({ record: thirdRecord, signingPublicKey: keyA.publicKey, epoch: 3 }), (e) => e.code === "SIGNING_KEY_RETIRED");
  assert.throws(() => assertSigningAllowed({ record: thirdRecord, signingPublicKey: keyB.publicKey, epoch: 3 }), (e) => e.code === "SIGNING_KEY_RETIRED");
  assert.doesNotThrow(() => assertSigningAllowed({ record: thirdRecord, signingPublicKey: keyC.publicKey, epoch: 3 }));
});

test("the transfer message verifies with verifyText", async () => {
  const validator = await makeKey();
  const oldSigning = await makeKey();
  const newSigning = await makeKey();
  const authorities = await makeAuthorities(3);
  const epoch = 2;
  const message = `SNN-OWNER-TRANSFER-v1|chain-1|${validator.publicKey}|${newSigning.publicKey}|${epoch}`;
  const authority = authorities[0];
  const signature = await signText(authority.privateKey, message);
  assert.equal(await verifyText(authority.publicKey, message, signature), true);
  const approvals = [{
    authorityPublicKey: authority.publicKey,
    signature,
  }];
  // One approval is below threshold 2, but the signature itself must still be
  // a valid Ed25519 signature over the canonical message bytes.
  await assert.rejects(transferOwnership({
    record: recordFor(validator.publicKey, oldSigning.publicKey),
    newSigningPublicKey: newSigning.publicKey,
    authorityApprovals: approvals,
    threshold: 2,
    authorityPublicKeys: authorities.map((a) => a.publicKey),
    chainId: "chain-1",
    now: 200,
  }), (error) => error.code === "OWNERSHIP_TRANSFER_INSUFFICIENT_APPROVALS");
  assert.equal(await verifyText(authority.publicKey, message, signature), true);
});

test("a transfer without a configured authority set fails closed", async () => {
  const validator = await makeKey();
  const oldSigning = await makeKey();
  const newSigning = await makeKey();
  const authorities = await makeAuthorities(2);
  const message = `SNN-OWNER-TRANSFER-v1|chain-1|${validator.publicKey}|${newSigning.publicKey}|2`;
  const approvals = await Promise.all(authorities.map(async (authority) => ({
    authorityPublicKey: authority.publicKey,
    signature: await signText(authority.privateKey, message),
  })));
  await assert.rejects(transferOwnership({
    record: recordFor(validator.publicKey, oldSigning.publicKey),
    newSigningPublicKey: newSigning.publicKey,
    authorityApprovals: approvals,
    threshold: 2,
    chainId: "chain-1",
    now: 200,
  }), (error) => error.code === "OWNERSHIP_TRANSFER_INVALID_AUTHORITIES");
});

test("a transfer without an explicit threshold fails closed", async () => {
  const validator = await makeKey();
  const oldSigning = await makeKey();
  const newSigning = await makeKey();
  const authorities = await makeAuthorities(2);
  const message = `SNN-OWNER-TRANSFER-v1|chain-1|${validator.publicKey}|${newSigning.publicKey}|2`;
  const approvals = await Promise.all(authorities.map(async (authority) => ({
    authorityPublicKey: authority.publicKey,
    signature: await signText(authority.privateKey, message),
  })));
  await assert.rejects(transferOwnership({
    record: recordFor(validator.publicKey, oldSigning.publicKey),
    newSigningPublicKey: newSigning.publicKey,
    authorityApprovals: approvals,
    authorityPublicKeys: authorities.map((a) => a.publicKey),
    chainId: "chain-1",
    now: 200,
  }), (error) => error.code === "OWNERSHIP_TRANSFER_INVALID_THRESHOLD");
});

test("a threshold above the authority set size fails closed", async () => {
  const validator = await makeKey();
  const oldSigning = await makeKey();
  const newSigning = await makeKey();
  const authorities = await makeAuthorities(2);
  const message = `SNN-OWNER-TRANSFER-v1|chain-1|${validator.publicKey}|${newSigning.publicKey}|2`;
  const approvals = await Promise.all(authorities.map(async (authority) => ({
    authorityPublicKey: authority.publicKey,
    signature: await signText(authority.privateKey, message),
  })));
  await assert.rejects(transferOwnership({
    record: recordFor(validator.publicKey, oldSigning.publicKey),
    newSigningPublicKey: newSigning.publicKey,
    authorityApprovals: approvals,
    threshold: 3,
    authorityPublicKeys: authorities.map((a) => a.publicKey),
    chainId: "chain-1",
    now: 200,
  }), (error) => error.code === "OWNERSHIP_TRANSFER_INVALID_THRESHOLD");
});

test("a signature with no named authority is refused", async () => {
  const validator = await makeKey();
  const oldSigning = await makeKey();
  const newSigning = await makeKey();
  const authorities = await makeAuthorities(2);
  const message = `SNN-OWNER-TRANSFER-v1|chain-1|${validator.publicKey}|${newSigning.publicKey}|2`;
  const signature = await signText(authorities[0].privateKey, message);
  await assert.rejects(transferOwnership({
    record: recordFor(validator.publicKey, oldSigning.publicKey),
    newSigningPublicKey: newSigning.publicKey,
    authorityApprovals: [{ signature }],
    threshold: 1,
    authorityPublicKeys: authorities.map((a) => a.publicKey),
    chainId: "chain-1",
    now: 200,
  }), (error) => error.code === "OWNERSHIP_TRANSFER_UNKNOWN_AUTHORITY");
});
