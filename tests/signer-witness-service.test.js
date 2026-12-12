import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createSignerWitnessService } from "../node/signer-witness-service.js";

const identity = Object.freeze({
  chainId: "snn-witness-service-test",
  validatorPublicKey: "a".repeat(64),
  signerInstanceId: "signer-01",
});
const fingerprint = "b".repeat(64);
const digest0 = "c".repeat(64);
const digest1 = "d".repeat(64);
const key = (value) => createHash("sha256").update(JSON.stringify([
  value.chainId, value.validatorPublicKey,
])).digest("hex");
const clientKey = (value) => createHash("sha256").update(JSON.stringify([
  value.chainId, value.validatorPublicKey, value.signerInstanceId,
])).digest("hex");

function memoryBackend() {
  const records = new Map();
  const tails = new Map();
  return {
    async read(id) {
      const tail = tails.get(id);
      if (tail) await tail;
      return records.get(id) ?? null;
    },
    async transact(id, callback) {
      const previous = tails.get(id) ?? Promise.resolve();
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      const tail = previous.then(() => gate);
      tails.set(id, tail);
      await previous;
      try {
        const current = records.get(id) ?? null;
        const { nextState, result } = await callback(current);
        if (nextState !== current) records.set(id, nextState);
        return result;
      } finally {
        release();
        if (tails.get(id) === tail) tails.delete(id);
      }
    },
  };
}

function setup(overrides = {}) {
  const backend = overrides.backend ?? memoryBackend();
  const service = createSignerWitnessService({
    backend,
    clients: { [fingerprint]: [clientKey(identity)] },
    authorizeEnrollment: async () => true,
    ...overrides,
  });
  return { backend, service };
}

async function enroll(service) {
  return service.enroll({
    clientFingerprint: fingerprint,
    request: {
      identity, expectedAbsent: true,
      initialJournalDigest: digest0,
      approval: "operator-approval-token-0001",
    },
  });
}

test("witness service requires durable backend contract, explicit client map and approval gate", () => {
  assert.throws(() => createSignerWitnessService({
    backend: {}, clients: {}, authorizeEnrollment: async () => true,
  }), /backend/);
  assert.throws(() => createSignerWitnessService({
    backend: memoryBackend(), clients: {}, authorizeEnrollment: async () => true,
  }), /client map/);
  assert.throws(() => createSignerWitnessService({
    backend: memoryBackend(), clients: { [fingerprint]: [clientKey(identity)] },
  }), /authorization callback/);
});

test("read distinguishes unknown identity from enrolled state and binds mTLS client", async () => {
  const { service } = setup();
  const unknown = await service.read({
    clientFingerprint: fingerprint, request: { identity },
  });
  assert.equal(unknown.state.status, "unenrolled");
  await assert.rejects(service.read({
    clientFingerprint: "f".repeat(64), request: { identity },
  }), (error) => error.code === "WITNESS_UNAUTHORIZED");
  await enroll(service);
  const enrolled = await service.read({
    clientFingerprint: fingerprint, request: { identity },
  });
  assert.equal(enrolled.state.status, "enrolled");
  assert.equal(enrolled.state.generation, 0);
  assert.equal(enrolled.state.journalDigest, digest0);
  assert.equal(enrolled.state.lastCommittedSequence, 1);
  assert.equal(Object.hasOwn(enrolled.state, "lastReceipt"), false);
});

test("witness state is validator-scoped and a replacement signer cannot silently enroll", async () => {
  const backend = memoryBackend();
  const replacement = Object.freeze({ ...identity, signerInstanceId: "signer-02" });
  const service = createSignerWitnessService({
    backend,
    clients: { [fingerprint]: [clientKey(identity), clientKey(replacement)] },
    authorizeEnrollment: async () => true,
  });
  await enroll(service);

  await assert.rejects(service.read({
    clientFingerprint: fingerprint, request: { identity: replacement },
  }), (error) => error.code === "WITNESS_OWNER_MISMATCH");

  await assert.rejects(service.enroll({
    clientFingerprint: fingerprint,
    request: {
      identity: replacement, expectedAbsent: true,
      initialJournalDigest: digest1,
      approval: "operator-approval-token-0002",
    },
  }), (error) => error.code === "WITNESS_OWNER_MISMATCH");

  await assert.rejects(service.advance({
    clientFingerprint: fingerprint,
    request: {
      identity: replacement,
      expectedGeneration: 0,
      expectedDigest: digest0,
      nextGeneration: 1,
      nextDigest: digest1,
    },
  }), (error) => error.code === "WITNESS_OWNER_MISMATCH");

  const current = await service.read({
    clientFingerprint: fingerprint, request: { identity },
  });
  assert.equal(current.state.status, "enrolled");
  assert.equal(current.state.generation, 0);
});

test("first enrollment is create-if-absent and exact retry returns the same receipt", async () => {
  let approvals = 0;
  const { backend } = setup();
  const service = createSignerWitnessService({
    backend,
    clients: { [fingerprint]: [clientKey(identity)] },
    authorizeEnrollment: async () => { approvals += 1; return true; },
  });
  const first = await enroll(service);
  const retry = await enroll(service);
  assert.deepEqual(retry, first);
  assert.equal(approvals, 2);
  await assert.rejects(service.enroll({
    clientFingerprint: fingerprint,
    request: {
      identity, expectedAbsent: true,
      initialJournalDigest: digest1,
      approval: "operator-approval-token-0002",
    },
  }), (error) => error.code === "WITNESS_ALREADY_ENROLLED");
});

test("CAS has one winner and exact retry is idempotent after a lost response", async () => {
  const { service } = setup();
  await enroll(service);
  const request = {
    identity, expectedGeneration: 0, expectedDigest: digest0,
    nextGeneration: 1, nextDigest: digest1,
  };
  const first = await service.advance({ clientFingerprint: fingerprint, request });
  const retry = await service.advance({ clientFingerprint: fingerprint, request });
  assert.deepEqual(retry, first);
  assert.equal(first.receipt.auditSequence, 2);
  await assert.rejects(service.advance({
    clientFingerprint: fingerprint,
    request: { ...request, nextDigest: "e".repeat(64) },
  }), (error) => error.code === "WITNESS_CAS_CONFLICT");
  const state = await service.read({
    clientFingerprint: fingerprint, request: { identity },
  });
  assert.equal(state.state.generation, 1);
  assert.equal(state.state.journalDigest, digest1);
  assert.equal(state.state.lastCommittedSequence, 2);
});

test("witness rejects a generation advance that does not change the journal digest", async () => {
  const { service } = setup();
  await enroll(service);
  await assert.rejects(service.advance({
    clientFingerprint: fingerprint,
    request: {
      identity, expectedGeneration: 0, expectedDigest: digest0,
      nextGeneration: 1, nextDigest: digest0,
    },
  }), (error) => error.code === "WITNESS_ADVANCE_INVALID");
  const state = await service.read({
    clientFingerprint: fingerprint, request: { identity },
  });
  assert.equal(state.state.generation, 0);
  assert.equal(state.state.journalDigest, digest0);
});

test("concurrent advances with one expected generation have exactly one winner", async () => {
  const { service } = setup();
  await enroll(service);
  const makeRequest = (nextDigest) => ({
    clientFingerprint: fingerprint,
    request: {
      identity, expectedGeneration: 0, expectedDigest: digest0,
      nextGeneration: 1, nextDigest,
    },
  });
  const outcomes = await Promise.allSettled([
    service.advance(makeRequest(digest1)),
    service.advance(makeRequest("e".repeat(64))),
  ]);
  assert.equal(outcomes.filter((item) => item.status === "fulfilled").length, 1);
  assert.equal(outcomes.filter((item) =>
    item.status === "rejected" && item.reason.code === "WITNESS_CAS_CONFLICT").length, 1);
  const state = await service.read({
    clientFingerprint: fingerprint, request: { identity },
  });
  assert.equal(state.state.generation, 1);
});

test("witness rejects an audit sequence that is not bound to its generation", async () => {
  const { service, backend } = setup();
  await enroll(service);
  await service.advance({
    clientFingerprint: fingerprint,
    request: {
      identity, expectedGeneration: 0, expectedDigest: digest0,
      nextGeneration: 1, nextDigest: digest1,
    },
  });

  await backend.transact(key(identity), (current) => {
    const auditSequence = 9;
    const receiptId = createHash("sha256").update(JSON.stringify([
      current.lastReceipt.operation,
      identity.chainId,
      identity.validatorPublicKey,
      identity.signerInstanceId,
      current.lastReceipt.oldGeneration,
      current.lastReceipt.newGeneration,
      current.lastReceipt.oldJournalDigest,
      current.lastReceipt.newJournalDigest,
      auditSequence,
    ])).digest("hex");
    const nextState = {
      ...current,
      lastCommittedSequence: auditSequence,
      lastReceipt: { ...current.lastReceipt, auditSequence, receiptId },
    };
    return { nextState, result: null };
  });

  await assert.rejects(service.read({
    clientFingerprint: fingerprint, request: { identity },
  }), (error) => error.code === "WITNESS_BACKEND_STATE_INVALID");
});

test("enrollment approval denial and revoked identities fail closed", async () => {
  const backend = memoryBackend();
  const denied = createSignerWitnessService({
    backend,
    clients: { [fingerprint]: [clientKey(identity)] },
    authorizeEnrollment: async () => false,
  });
  await assert.rejects(enroll(denied), (error) => error.code === "WITNESS_UNAUTHORIZED");
  const { service } = setup({ backend });
  await enroll(service);
  await backend.transact(key(identity), (current) => ({
    nextState: { ...current, status: "revoked" }, result: null,
  }));
  await assert.rejects(service.advance({
    clientFingerprint: fingerprint,
    request: {
      identity, expectedGeneration: 0, expectedDigest: digest0,
      nextGeneration: 1, nextDigest: digest1,
    },
  }), (error) => error.code === "WITNESS_REVOKED");
});


test("witness service rejects unknown fields in persisted backend records", async () => {
  const { service, backend } = setup();
  await enroll(service);
  await backend.transact(key(identity), (current) => ({
    nextState: { ...current, operatorOverride: true },
    result: null,
  }));
  await assert.rejects(service.read({
    clientFingerprint: fingerprint,
    request: { identity },
  }), (error) => error.code === "WITNESS_BACKEND_STATE_INVALID");
});


test("witness service rejects unknown request fields on read, enrollment, and advance", async () => {
  const { service } = setup();
  await assert.rejects(service.read({
    clientFingerprint: fingerprint,
    request: { identity, debug: true },
  }), (error) => error.code === "WITNESS_IDENTITY_INVALID");

  await assert.rejects(service.enroll({
    clientFingerprint: fingerprint,
    request: {
      identity, expectedAbsent: true, initialJournalDigest: digest0,
      approval: "operator-approval-token-0001", bypassApproval: true,
    },
  }), (error) => error.code === "WITNESS_ENROLLMENT_INVALID");

  await enroll(service);
  await assert.rejects(service.advance({
    clientFingerprint: fingerprint,
    request: {
      identity, expectedGeneration: 0, expectedDigest: digest0,
      nextGeneration: 1, nextDigest: digest1, force: true,
    },
  }), (error) => error.code === "WITNESS_ADVANCE_INVALID");
});
