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
  // enroll -> 1, advance to g -> 2g, update-digest at g -> 2g + 1 (issue #206).
  const auditSequence = operation === "enroll" ? 1
    : operation === "advance" ? 2 * newGeneration : 2 * newGeneration + 1;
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
    journalDigest: digest0, lastCommittedSequence: 7,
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
        journalDigest: digest0, lastCommittedSequence: 4,
      },
    },
  }));
  // generation + 1 was the old advance-only model; it is no longer a valid audit position.
  await assert.rejects(inconsistentSequence.read(), /WITNESS_STATE_INVALID/);
  for (const lastCommittedSequence of [5, 8]) {
    const outOfRange = makeClient(() => ({
      status: 200,
      body: { state: { ...identity, status: "enrolled", generation: 3, journalDigest: digest0, lastCommittedSequence } },
    }));
    await assert.rejects(outOfRange.read(), /WITNESS_STATE_INVALID/);
  }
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

test("witness CAS conflict and revoked state remain explicit fail-closed errors", async () => {
  for (const code of ["WITNESS_CAS_CONFLICT", "WITNESS_REVOKED", "WITNESS_STALE"]) {
    const client = makeClient(() => ({ status: 200, body: { error: code } }));
    await assert.rejects(client.read(), (error) => error instanceof SignerWitnessError && error.code === code);
  }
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


test("updateDigest keeps the generation, changes only the digest, and validates its receipt", async () => {
  const calls = [];
  const client = makeClient(() => ({
    status: 200,
    body: { receipt: receipt("update-digest", 5, 5, digest0, digest1) },
  }), calls);
  const result = await client.updateDigest({
    expectedGeneration: 5, expectedDigest: digest0, nextDigest: digest1,
  });
  assert.equal(result.operation, "update-digest");
  assert.equal(result.oldGeneration, 5);
  assert.equal(result.newGeneration, 5);
  assert.equal(result.auditSequence, 11);
  assert.equal(calls[0].path, "/v1/witness/update-digest");
  assert.deepEqual(Object.keys(calls[0].body).sort(),
    ["expectedDigest", "expectedGeneration", "identity", "nextDigest"]);
});

test("updateDigest refuses unchanged digests and generation 0 before any request", async () => {
  const calls = [];
  const client = makeClient(() => { throw new Error("must not be called"); }, calls);
  await assert.rejects(client.updateDigest({
    expectedGeneration: 2, expectedDigest: digest0, nextDigest: digest0,
  }), /must change/);
  await assert.rejects(client.updateDigest({
    expectedGeneration: 0, expectedDigest: digest0, nextDigest: digest1,
  }), /prior witnessed advance/);
  assert.equal(calls.length, 0);
});

test("updateDigest rejects receipts that move the generation or use the wrong audit position", async () => {
  const moved = makeClient(() => ({
    status: 200, body: { receipt: receipt("update-digest", 5, 6, digest0, digest1) },
  }));
  await assert.rejects(moved.updateDigest({
    expectedGeneration: 5, expectedDigest: digest0, nextDigest: digest1,
  }), /WITNESS_RECEIPT_INVALID/);

  const asAdvance = makeClient(() => ({
    status: 200, body: { receipt: receipt("advance", 5, 5, digest0, digest1) },
  }));
  await assert.rejects(asAdvance.updateDigest({
    expectedGeneration: 5, expectedDigest: digest0, nextDigest: digest1,
  }), /WITNESS_RECEIPT_INVALID/);

  const wrongSequence = { ...receipt("update-digest", 5, 5, digest0, digest1), auditSequence: 10 };
  wrongSequence.receiptId = createHash("sha256").update(JSON.stringify([
    wrongSequence.operation, identity.chainId, identity.validatorPublicKey, identity.signerInstanceId,
    5, 5, digest0, digest1, 10,
  ])).digest("hex");
  const sequenced = makeClient(() => ({ status: 200, body: { receipt: wrongSequence } }));
  await assert.rejects(sequenced.updateDigest({
    expectedGeneration: 5, expectedDigest: digest0, nextDigest: digest1,
  }), /WITNESS_RECEIPT_INVALID/);
});

test("digest-update ordering errors from the witness stay explicit", async () => {
  for (const code of ["WITNESS_DIGEST_UPDATE_PENDING", "WITNESS_DIGEST_UPDATE_NOT_ALLOWED"]) {
    const client = makeClient(() => ({ status: 200, body: { error: code } }));
    await assert.rejects(client.updateDigest({
      expectedGeneration: 1, expectedDigest: digest0, nextDigest: digest1,
    }), (error) => error instanceof SignerWitnessError && error.code === code);
  }
});
