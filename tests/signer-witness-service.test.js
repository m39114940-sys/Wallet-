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
    authorizeEnrollment: async () => { approvals += 1; return approvals === 1; },
  });
  const first = await enroll(service);
  const retry = await enroll(service);
  assert.deepEqual(retry, first);
  assert.equal(approvals, 1);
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

// ---- Issue #206: digest-only update (intent -> signed) without a generation bump ----
const digest2 = "e".repeat(64);
const digest3 = "f".repeat(64);
const call = (service, method, request) =>
  service[method]({ clientFingerprint: fingerprint, request: { identity, ...request } });
const intent = (service, g, from, to) => call(service, "advance", {
  expectedGeneration: g, expectedDigest: from, nextGeneration: g + 1, nextDigest: to,
});
const settle = (service, g, from, to) => call(service, "updateDigest", {
  expectedGeneration: g, expectedDigest: from, nextDigest: to,
});

test("advance then updateDigest keeps generation = record count and audits both transitions", async () => {
  const { service } = setup();
  await enroll(service);
  const a = await intent(service, 0, digest0, digest1);
  assert.equal(a.receipt.auditSequence, 2);
  const u = await settle(service, 1, digest1, digest2);
  assert.equal(u.receipt.operation, "update-digest");
  assert.equal(u.receipt.oldGeneration, 1);
  assert.equal(u.receipt.newGeneration, 1);
  assert.equal(u.receipt.auditSequence, 3);
  const { state } = await call(service, "read", {});
  assert.equal(state.generation, 1);
  assert.equal(state.journalDigest, digest2);
  assert.equal(state.lastCommittedSequence, 3);

  const a2 = await intent(service, 1, digest2, digest3);
  assert.equal(a2.receipt.auditSequence, 4);
  assert.equal((await call(service, "read", {})).state.generation, 2);
});

test("updateDigest exact retry is idempotent; a different digest is a CAS conflict", async () => {
  const { service } = setup();
  await enroll(service);
  await intent(service, 0, digest0, digest1);
  const first = await settle(service, 1, digest1, digest2);
  const retry = await settle(service, 1, digest1, digest2);
  assert.deepEqual(retry, first);
  await assert.rejects(settle(service, 1, digest1, digest3),
    (error) => error.code === "WITNESS_CAS_CONFLICT");
  assert.equal((await call(service, "read", {})).state.lastCommittedSequence, 3);
});

test("a second intent cannot be witnessed before the pending one is settled", async () => {
  const { service } = setup();
  await enroll(service);
  await intent(service, 0, digest0, digest1);
  await assert.rejects(intent(service, 1, digest1, digest2),
    (error) => error.code === "WITNESS_DIGEST_UPDATE_PENDING");
  const { state } = await call(service, "read", {});
  assert.equal(state.generation, 1);
  assert.equal(state.journalDigest, digest1);
});

test("updateDigest is refused right after enrollment or twice for one intent", async () => {
  const { service } = setup();
  await enroll(service);
  await assert.rejects(settle(service, 0, digest0, digest1),
    (error) => error.code === "WITNESS_DIGEST_UPDATE_INVALID");
  await intent(service, 0, digest0, digest1);
  await settle(service, 1, digest1, digest2);
  await assert.rejects(settle(service, 1, digest2, digest3),
    (error) => error.code === "WITNESS_DIGEST_UPDATE_NOT_ALLOWED");
});

test("updateDigest validates input and cannot lower or move the generation", async () => {
  const { service } = setup();
  await enroll(service);
  await intent(service, 0, digest0, digest1);
  await assert.rejects(settle(service, 1, digest1, digest1),
    (error) => error.code === "WITNESS_DIGEST_UPDATE_INVALID");
  await assert.rejects(call(service, "updateDigest", {
    expectedGeneration: 1, expectedDigest: "bad", nextDigest: digest2,
  }), (error) => error.code === "WITNESS_DIGEST_UPDATE_INVALID");
  // A restored older journal (stale generation/digest) is refused by CAS.
  await assert.rejects(settle(service, 0, digest0, digest2),
    (error) => error.code === "WITNESS_DIGEST_UPDATE_INVALID");
  await assert.rejects(settle(service, 2, digest1, digest2),
    (error) => error.code === "WITNESS_CAS_CONFLICT");
  assert.equal((await call(service, "read", {})).state.generation, 1);
});

test("concurrent digest updates for one intent have exactly one winner", async () => {
  const { service } = setup();
  await enroll(service);
  await intent(service, 0, digest0, digest1);
  const outcomes = await Promise.allSettled([
    settle(service, 1, digest1, digest2),
    settle(service, 1, digest1, digest3),
  ]);
  assert.equal(outcomes.filter((o) => o.status === "fulfilled").length, 1);
  assert.equal(outcomes.filter((o) =>
    o.status === "rejected" && o.reason.code === "WITNESS_CAS_CONFLICT").length, 1);
});

test("unauthorized, revoked, and unenrolled identities cannot update the digest", async () => {
  const { service, backend } = setup();
  await assert.rejects(settle(service, 1, digest0, digest1),
    (error) => error.code === "WITNESS_UNENROLLED");
  await enroll(service);
  await intent(service, 0, digest0, digest1);
  await assert.rejects(service.updateDigest({
    clientFingerprint: "0".repeat(64),
    request: { identity, expectedGeneration: 1, expectedDigest: digest1, nextDigest: digest2 },
  }), (error) => error.code === "WITNESS_UNAUTHORIZED");
  await backend.transact(key(identity), (current) => ({
    nextState: { ...current, status: "revoked" }, result: null,
  }));
  await assert.rejects(settle(service, 1, digest1, digest2),
    (error) => error.code === "WITNESS_REVOKED");
});

test("backend state with an update-digest receipt at the wrong audit position is rejected", async () => {
  const { service, backend } = setup();
  await enroll(service);
  await intent(service, 0, digest0, digest1);
  await settle(service, 1, digest1, digest2);
  await backend.transact(key(identity), (current) => {
    const auditSequence = 2; // update-digest at generation 1 must be 3
    const r = current.lastReceipt;
    const receiptId = createHash("sha256").update(JSON.stringify([
      r.operation, identity.chainId, identity.validatorPublicKey, identity.signerInstanceId,
      r.oldGeneration, r.newGeneration, r.oldJournalDigest, r.newJournalDigest, auditSequence,
    ])).digest("hex");
    return {
      nextState: { ...current, lastCommittedSequence: auditSequence,
        lastReceipt: { ...r, auditSequence, receiptId } },
      result: null,
    };
  });
  await assert.rejects(call(service, "read", {}),
    (error) => error.code === "WITNESS_BACKEND_STATE_INVALID");
});
