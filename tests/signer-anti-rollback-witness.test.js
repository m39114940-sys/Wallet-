import { test } from "node:test";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import {
  createRemoteSignerWitnessClient,
  SignerWitnessError,
} from "../node/signer-anti-rollback-witness.js";

const identity = {
  chainId: "snn-witness-test",
  validatorPublicKey: "a".repeat(64),
  signerInstanceId: "signer-instance-01",
};
const clientIdentity = { key: "client-key-pem", cert: "client-cert-pem" };
const serverFingerprint = "b".repeat(64);
const digest0 = "c".repeat(64);
const digest1 = "d".repeat(64);

function makeClient(handler, calls = []) {
  return createRemoteSignerWitnessClient({
    endpoint: "https://witness.example",
    identity,
    clientIdentity,
    serverFingerprint,
    request: async (args) => {
      calls.push(args);
      return handler(args);
    },
  });
}

function receipt(operation, oldGeneration, newGeneration, oldJournalDigest, newJournalDigest) {
  const auditSequence = newGeneration === 0 ? 1 : newGeneration + 1;
  const receiptId = createHash("sha256").update(JSON.stringify([
    operation, identity.chainId, identity.validatorPublicKey, identity.signerInstanceId,
    oldGeneration, newGeneration, oldJournalDigest, newJournalDigest, auditSequence,
  ])).digest("hex");
  return {
    operation, identity, oldGeneration, newGeneration, oldJournalDigest, newJournalDigest,
    auditSequence, receiptId,
  };
}

test("remote witness client requires pinned HTTPS and a dedicated mTLS identity", () => {
  assert.throws(() => createRemoteSignerWitnessClient({
    endpoint: "http://witness.example", identity, clientIdentity, serverFingerprint,
  }), /HTTPS origin/);
  assert.throws(() => createRemoteSignerWitnessClient({
    endpoint: "https://witness.example", identity, serverFingerprint,
  }), /mTLS client identity/);
  assert.throws(() => createRemoteSignerWitnessClient({
    endpoint: "https://witness.example", identity, clientIdentity,
  }), /SPKI fingerprint/);
});

test("read returns only an identity-bound enrolled witness state", async () => {
  const state = {
    ...identity, status: "enrolled", generation: 3,
    journalDigest: digest0, lastCommittedSequence: 4,
  };
  const calls = [];
  const client = makeClient(() => ({ status: 200, body: { state } }), calls);
  assert.deepEqual(await client.read(), state);
  assert.equal(calls[0].path, "/v1/witness/read");
  assert.deepEqual(calls[0].body.identity, identity);
  assert.equal(calls[0].pins.has(serverFingerprint), true);
  assert.deepEqual(calls[0].identity, clientIdentity);
});

test("read rejects a witness state for another validator or malformed generation", async () => {
  const client = makeClient(() => ({
    status: 200,
    body: { state: { ...identity, validatorPublicKey: "f".repeat(64), status: "unenrolled" } },
  }));
  await assert.rejects(client.read(), /WITNESS_IDENTITY_OR_STATE_INVALID/);
  const malformed = makeClient(() => ({
    status: 200,
    body: { state: { ...identity, status: "enrolled", generation: -1, journalDigest: digest0, lastCommittedSequence: 0 } },
  }));
  await assert.rejects(malformed.read(), /WITNESS_STATE_INVALID/);

  const inconsistentSequence = makeClient(() => ({
    status: 200,
    body: {
      state: {
        ...identity, status: "enrolled", generation: 3,
        journalDigest: digest0, lastCommittedSequence: 7,
      },
    },
  }));
  await assert.rejects(inconsistentSequence.read(), /WITNESS_STATE_INVALID/);
});

test("first enrollment requires an approval token and validates the create-if-absent receipt", async () => {
  const calls = [];
  const client = makeClient(() => ({
    status: 200,
    body: { receipt: receipt("enroll", null, 0, null, digest0) },
  }), calls);
  await assert.rejects(client.enroll({ initialJournalDigest: digest0, approval: "short" }), /approval token/);
  const result = await client.enroll({ initialJournalDigest: digest0, approval: "operator-approval-0001" });
  assert.equal(result.operation, "enroll");
  assert.equal(calls[0].path, "/v1/witness/enroll");
  assert.equal(calls[0].body.expectedAbsent, true);
  assert.equal(calls[0].body.initialJournalDigest, digest0);
});

test("enrollment rejects a receipt with a forged deterministic commitment", async () => {
  const forged = { ...receipt("enroll", null, 0, null, digest0), receiptId: "e".repeat(64) };
  const client = makeClient(() => ({ status: 200, body: { receipt: forged } }));
  await assert.rejects(
    client.enroll({ initialJournalDigest: digest0, approval: "operator-approval-0001" }),
    /WITNESS_RECEIPT_INVALID/,
  );
});

test("enrollment rejects a self-consistent receipt with an invalid audit sequence", async () => {
  const malformed = { ...receipt("enroll", null, 0, null, digest0), auditSequence: 9 };
  malformed.receiptId = createHash("sha256").update(JSON.stringify([
    malformed.operation, identity.chainId, identity.validatorPublicKey, identity.signerInstanceId,
    malformed.oldGeneration, malformed.newGeneration, malformed.oldJournalDigest,
    malformed.newJournalDigest, malformed.auditSequence,
  ])).digest("hex");
  const client = makeClient(() => ({ status: 200, body: { receipt: malformed } }));
  await assert.rejects(
    client.enroll({ initialJournalDigest: digest0, approval: "operator-approval-0001" }),
    /WITNESS_RECEIPT_INVALID/,
  );
});

test("enrollment rejects a receipt for a different digest or identity", async () => {
  const client = makeClient(() => ({
    status: 200,
    body: { receipt: receipt("enroll", null, 0, null, digest1) },
  }));
  await assert.rejects(
    client.enroll({ initialJournalDigest: digest0, approval: "operator-approval-0001" }),
    /WITNESS_RECEIPT_INVALID/,
  );
});

test("witness client rejects a no-op digest advance before sending a request", async () => {
  const calls = [];
  const client = makeClient(() => { throw new Error("request must not be sent"); }, calls);
  await assert.rejects(client.advance({
    expectedGeneration: 4, expectedDigest: digest0,
    nextGeneration: 5, nextDigest: digest0,
  }), /exactly one/);
  assert.equal(calls.length, 0);
});

test("advance enforces a one-step generation CAS and validates its receipt", async () => {
  const calls = [];
  const client = makeClient(() => ({
    status: 200,
    body: { receipt: receipt("advance", 4, 5, digest0, digest1) },
  }), calls);
  await assert.rejects(client.advance({
    expectedGeneration: 4, expectedDigest: digest0, nextGeneration: 6, nextDigest: digest1,
  }), /exactly one/);
  const result = await client.advance({
    expectedGeneration: 4, expectedDigest: digest0, nextGeneration: 5, nextDigest: digest1,
  });
  assert.equal(result.newGeneration, 5);
  assert.equal(calls[0].path, "/v1/witness/advance");
  assert.equal(calls[0].body.expectedGeneration, 4);
  assert.equal(calls[0].body.expectedDigest, digest0);
});

test("witness HTTP error statuses preserve explicit fail-closed service codes", async () => {
  for (const [code, status] of [
    ["WITNESS_UNENROLLED", 404],
    ["WITNESS_UNAUTHORIZED", 403],
    ["WITNESS_ALREADY_ENROLLED", 409],
    ["WITNESS_OWNER_MISMATCH", 409],
    ["WITNESS_CAS_CONFLICT", 409],
    ["WITNESS_REVOKED", 409],
    ["WITNESS_IDENTITY_INVALID", 400],
    ["WITNESS_ENROLLMENT_INVALID", 400],
    ["WITNESS_ADVANCE_INVALID", 400],
  ]) {
    const client = makeClient(() => ({ status, body: { error: code } }));
    await assert.rejects(client.read(), (error) =>
      error instanceof SignerWitnessError && error.code === code);
  }
  const mismatched = makeClient(() => ({
    status: 200, body: { error: "WITNESS_CAS_CONFLICT" },
  }));
  await assert.rejects(mismatched.read(), (error) =>
    error instanceof SignerWitnessError && error.code === "WITNESS_REQUEST_REJECTED");
});

test("witness network failures and non-success HTTP responses fail closed", async () => {
  const offline = makeClient(() => { throw new Error("network down"); });
  await assert.rejects(offline.read(), (error) => error.code === "WITNESS_UNAVAILABLE");
  const rejected = makeClient(() => ({ status: 503, body: { error: "busy" } }));
  await assert.rejects(rejected.read(), (error) => error.code === "WITNESS_REQUEST_REJECTED");
});


test("witness client rejects extra response wrapper fields", async () => {
  const readClient = makeClient(() => ({
    status: 200,
    body: {
      state: {
        ...identity, status: "enrolled", generation: 1,
        journalDigest: digest0, lastCommittedSequence: 1,
      },
      stale: false,
    },
  }));
  await assert.rejects(readClient.read(), (error) => error.code === "WITNESS_RESPONSE_SCHEMA_INVALID");

  const enrollClient = makeClient(() => ({
    status: 200,
    body: {
      receipt: receipt("enroll", null, 0, null, digest0),
      debug: "must-not-be-accepted",
    },
  }));
  await assert.rejects(
    enrollClient.enroll({ initialJournalDigest: digest0, approval: "operator-approval-0001" }),
    (error) => error.code === "WITNESS_RESPONSE_SCHEMA_INVALID",
  );
});

test("witness client rejects receipts with unrecognized nested identity fields", async () => {
  const malformedReceipt = {
    ...receipt("enroll", null, 0, null, digest0),
    identity: { ...identity, operatorOverride: true },
  };
  const client = makeClient(() => ({ status: 200, body: { receipt: malformedReceipt } }));
  await assert.rejects(
    client.enroll({ initialJournalDigest: digest0, approval: "operator-approval-0001" }),
    /WITNESS_RECEIPT_INVALID/,
  );
});
