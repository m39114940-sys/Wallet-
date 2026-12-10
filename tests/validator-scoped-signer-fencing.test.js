import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

// Executable protocol reference only. This model is deliberately isolated from
// production signing and uses an in-memory serialized backend. It cannot prove
// durability, independent trust, or enforcement at a private-key/HSM boundary.

const chainId = "snn-validator-fencing-reference";
const validatorPublicKey = "a".repeat(64);
const digest0 = "b".repeat(64);
const digest1 = "c".repeat(64);
const digest2 = "d".repeat(64);
const ownerA = "signer-a";
const ownerB = "signer-b";

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function validatorKey(chain, validator) {
  return createHash("sha256").update(JSON.stringify([chain, validator])).digest("hex");
}

function makeReceipt(fields) {
  const body = {
    operation: fields.operation,
    operationId: fields.operationId,
    chainId: fields.chainId,
    validatorPublicKey: fields.validatorPublicKey,
    oldOwner: fields.oldOwner ?? null,
    newOwner: fields.newOwner,
    oldOwnershipEpoch: fields.oldOwnershipEpoch ?? null,
    newOwnershipEpoch: fields.newOwnershipEpoch,
    oldJournalGeneration: fields.oldJournalGeneration ?? null,
    newJournalGeneration: fields.newJournalGeneration,
    oldJournalDigest: fields.oldJournalDigest ?? null,
    newJournalDigest: fields.newJournalDigest,
    auditSequence: fields.auditSequence,
  };
  return Object.freeze({
    ...body,
    receiptId: createHash("sha256").update(JSON.stringify(body)).digest("hex"),
  });
}

function memoryTransactionalBackend() {
  const records = new Map();
  const tails = new Map();
  let available = true;
  return {
    setAvailable(value) { available = value; },
    async read(key) {
      if (!available) fail("WITNESS_BACKEND_UNAVAILABLE");
      const tail = tails.get(key);
      if (tail) await tail;
      return records.get(key) ?? null;
    },
    async transact(key, callback) {
      if (!available) fail("WITNESS_BACKEND_UNAVAILABLE");
      const previous = tails.get(key) ?? Promise.resolve();
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      const tail = previous.then(() => gate);
      tails.set(key, tail);
      await previous;
      try {
        if (!available) fail("WITNESS_BACKEND_UNAVAILABLE");
        const current = records.get(key) ?? null;
        const { nextState, result } = await callback(current);
        if (nextState !== current) records.set(key, nextState);
        return result;
      } finally {
        release();
        if (tails.get(key) === tail) tails.delete(key);
      }
    },
  };
}

function createOwnershipReference({ backend }) {
  async function enroll({ signerInstanceId, initialJournalDigest, operationId, approvalEvidence }) {
    if (!signerInstanceId || !/^[a-f0-9]{64}$/.test(initialJournalDigest ?? "") ||
        !operationId || !approvalEvidence) fail("FENCING_ENROLLMENT_INVALID");
    const key = validatorKey(chainId, validatorPublicKey);
    return backend.transact(key, (current) => {
      if (current) {
        if (current.lastReceipt.operationId === operationId) {
          if (current.lastReceipt.operation === "enroll" &&
              current.owner === signerInstanceId &&
              current.journalDigest === initialJournalDigest) {
            return { nextState: current, result: current.lastReceipt };
          }
          fail("FENCING_OPERATION_ID_REUSE");
        }
        fail("FENCING_OWNER_ALREADY_ENROLLED");
      }
      const receipt = makeReceipt({
        operation: "enroll", operationId, chainId, validatorPublicKey,
        newOwner: signerInstanceId, newOwnershipEpoch: 1,
        newJournalGeneration: 0, newJournalDigest: initialJournalDigest,
        auditSequence: 1,
      });
      const next = {
        chainId, validatorPublicKey, status: "active",
        owner: signerInstanceId, ownershipEpoch: 1,
        journalGeneration: 0, journalDigest: initialJournalDigest,
        auditSequence: 1, lastReceipt: receipt,
      };
      return { nextState: next, result: receipt };
    });
  }

  async function advance({ signerInstanceId, ownershipEpoch, expectedGeneration,
    expectedDigest, nextDigest, operationId }) {
    const key = validatorKey(chainId, validatorPublicKey);
    return backend.transact(key, (current) => {
      if (!current || current.status !== "active") fail("FENCING_NOT_ACTIVE");
      if (current.owner !== signerInstanceId || current.ownershipEpoch !== ownershipEpoch) {
        fail("FENCING_STALE_OWNER");
      }
      if (current.lastReceipt.operationId === operationId) {
        const prior = current.lastReceipt;
        if (prior.operation === "advance" &&
            prior.oldOwner === signerInstanceId &&
            prior.oldOwnershipEpoch === ownershipEpoch &&
            prior.oldJournalGeneration === expectedGeneration &&
            prior.oldJournalDigest === expectedDigest &&
            prior.newJournalDigest === nextDigest) {
          return { nextState: current, result: prior };
        }
        fail("FENCING_OPERATION_ID_REUSE");
      }
      if (current.journalGeneration !== expectedGeneration ||
          current.journalDigest !== expectedDigest ||
          !/^[a-f0-9]{64}$/.test(nextDigest ?? "") ||
          !operationId) fail("FENCING_JOURNAL_CAS_CONFLICT");
      const receipt = makeReceipt({
        operation: "advance", operationId, chainId, validatorPublicKey,
        oldOwner: current.owner, newOwner: current.owner,
        oldOwnershipEpoch: current.ownershipEpoch,
        newOwnershipEpoch: current.ownershipEpoch,
        oldJournalGeneration: current.journalGeneration,
        newJournalGeneration: current.journalGeneration + 1,
        oldJournalDigest: current.journalDigest, newJournalDigest: nextDigest,
        auditSequence: current.auditSequence + 1,
      });
      const next = {
        ...current, journalGeneration: current.journalGeneration + 1,
        journalDigest: nextDigest, auditSequence: current.auditSequence + 1,
        lastReceipt: receipt,
      };
      return { nextState: next, result: receipt };
    });
  }

  async function handoff({ oldSignerInstanceId, newSignerInstanceId, expectedOwnershipEpoch,
    expectedJournalDigest, operationId, approvalEvidence }) {
    const key = validatorKey(chainId, validatorPublicKey);
    if (!newSignerInstanceId || !operationId || !approvalEvidence) {
      fail("FENCING_HANDOFF_INVALID");
    }
    return backend.transact(key, (current) => {
      if (!current || current.status !== "active") fail("FENCING_NOT_ACTIVE");
      if (current.lastReceipt.operationId === operationId) {
        const prior = current.lastReceipt;
        if (prior.operation === "handoff" &&
            prior.oldOwner === oldSignerInstanceId &&
            prior.newOwner === newSignerInstanceId &&
            prior.oldOwnershipEpoch === expectedOwnershipEpoch &&
            prior.oldJournalDigest === expectedJournalDigest) {
          return { nextState: current, result: prior };
        }
        fail("FENCING_OPERATION_ID_REUSE");
      }
      if (current.owner !== oldSignerInstanceId ||
          current.ownershipEpoch !== expectedOwnershipEpoch ||
          current.journalDigest !== expectedJournalDigest ||
          newSignerInstanceId === oldSignerInstanceId) {
        fail("FENCING_HANDOFF_CONFLICT");
      }
      const receipt = makeReceipt({
        operation: "handoff", operationId, chainId, validatorPublicKey,
        oldOwner: current.owner, newOwner: newSignerInstanceId,
        oldOwnershipEpoch: current.ownershipEpoch,
        newOwnershipEpoch: current.ownershipEpoch + 1,
        oldJournalGeneration: current.journalGeneration,
        newJournalGeneration: current.journalGeneration,
        oldJournalDigest: current.journalDigest,
        newJournalDigest: current.journalDigest,
        auditSequence: current.auditSequence + 1,
      });
      const next = {
        ...current, owner: newSignerInstanceId,
        ownershipEpoch: current.ownershipEpoch + 1,
        auditSequence: current.auditSequence + 1, lastReceipt: receipt,
      };
      return { nextState: next, result: receipt };
    });
  }

  return Object.freeze({ enroll, advance, handoff });
}

function setup() {
  const backend = memoryTransactionalBackend();
  return { backend, ownership: createOwnershipReference({ backend }) };
}

test("two different signer instances racing for one validator produce exactly one owner", async () => {
  const { ownership, backend } = setup();
  const results = await Promise.allSettled([
    ownership.enroll({
      signerInstanceId: ownerA, initialJournalDigest: digest0,
      operationId: "enroll-a", approvalEvidence: "external-approval-a",
    }),
    ownership.enroll({
      signerInstanceId: ownerB, initialJournalDigest: digest0,
      operationId: "enroll-b", approvalEvidence: "external-approval-b",
    }),
  ]);
  assert.equal(results.filter((item) => item.status === "fulfilled").length, 1);
  assert.equal(results.filter((item) =>
    item.status === "rejected" && item.reason.code === "FENCING_OWNER_ALREADY_ENROLLED").length, 1);
  const state = await backend.read(validatorKey(chainId, validatorPublicKey));
  assert.ok([ownerA, ownerB].includes(state.owner));
  assert.equal(state.ownershipEpoch, 1);
});

test("exact enrollment retry returns the same receipt without creating another epoch", async () => {
  const { ownership, backend } = setup();
  const request = {
    signerInstanceId: ownerA, initialJournalDigest: digest0,
    operationId: "enroll-a", approvalEvidence: "external-approval-a",
  };
  const first = await ownership.enroll(request);
  const retry = await ownership.enroll(request);
  assert.deepEqual(retry, first);
  const state = await backend.read(validatorKey(chainId, validatorPublicKey));
  assert.equal(state.ownershipEpoch, 1);
  assert.equal(state.auditSequence, 1);
});

test("journal advances require the current owner, epoch, generation and digest", async () => {
  const { ownership, backend } = setup();
  await ownership.enroll({
    signerInstanceId: ownerA, initialJournalDigest: digest0,
    operationId: "enroll-a", approvalEvidence: "external-approval-a",
  });
  const request = {
    signerInstanceId: ownerA, ownershipEpoch: 1,
    expectedGeneration: 0, expectedDigest: digest0,
    nextDigest: digest1, operationId: "advance-1",
  };
  const first = await ownership.advance(request);
  assert.deepEqual(await ownership.advance(request), first);
  await assert.rejects(ownership.advance({ ...request, expectedGeneration: 1, nextDigest: digest1 }),
    { code: "FENCING_OPERATION_ID_REUSE" });
  await assert.rejects(ownership.advance({ ...request, nextDigest: digest2, operationId: "advance-conflict" }),
    { code: "FENCING_JOURNAL_CAS_CONFLICT" });
  const state = await backend.read(validatorKey(chainId, validatorPublicKey));
  assert.equal(state.journalGeneration, 1);
  assert.equal(state.auditSequence, 2);
});

test("competing journal advances from one generation have exactly one winner", async () => {
  const { ownership, backend } = setup();
  await ownership.enroll({
    signerInstanceId: ownerA, initialJournalDigest: digest0,
    operationId: "enroll-a", approvalEvidence: "external-approval-a",
  });
  const request = (nextDigest, operationId) => ({
    signerInstanceId: ownerA, ownershipEpoch: 1,
    expectedGeneration: 0, expectedDigest: digest0,
    nextDigest, operationId,
  });
  const results = await Promise.allSettled([
    ownership.advance(request(digest1, "advance-a")),
    ownership.advance(request(digest2, "advance-b")),
  ]);
  assert.equal(results.filter((item) => item.status === "fulfilled").length, 1);
  assert.equal(results.filter((item) =>
    item.status === "rejected" && item.reason.code === "FENCING_JOURNAL_CAS_CONFLICT").length, 1);
  const state = await backend.read(validatorKey(chainId, validatorPublicKey));
  assert.equal(state.journalGeneration, 1);
  assert.equal(state.auditSequence, 2);
  assert.ok([digest1, digest2].includes(state.journalDigest));
});

test("handoff increments the ownership epoch and rejects the former owner", async () => {
  const { ownership, backend } = setup();
  await ownership.enroll({
    signerInstanceId: ownerA, initialJournalDigest: digest0,
    operationId: "enroll-a", approvalEvidence: "external-approval-a",
  });
  const handoff = await ownership.handoff({
    oldSignerInstanceId: ownerA, newSignerInstanceId: ownerB,
    expectedOwnershipEpoch: 1, expectedJournalDigest: digest0,
    operationId: "handoff-a-b", approvalEvidence: "dual-control-evidence",
  });
  assert.equal(handoff.newOwnershipEpoch, 2);
  assert.deepEqual(await ownership.handoff({
    oldSignerInstanceId: ownerA, newSignerInstanceId: ownerB,
    expectedOwnershipEpoch: 1, expectedJournalDigest: digest0,
    operationId: "handoff-a-b", approvalEvidence: "dual-control-evidence",
  }), handoff);
  await assert.rejects(ownership.handoff({
    oldSignerInstanceId: ownerA, newSignerInstanceId: "signer-c",
    expectedOwnershipEpoch: 1, expectedJournalDigest: digest0,
    operationId: "handoff-a-b", approvalEvidence: "dual-control-evidence",
  }), { code: "FENCING_OPERATION_ID_REUSE" });
  await assert.rejects(ownership.advance({
    signerInstanceId: ownerA, ownershipEpoch: 1,
    expectedGeneration: 0, expectedDigest: digest0,
    nextDigest: digest1, operationId: "stale-advance",
  }), { code: "FENCING_STALE_OWNER" });
  const accepted = await ownership.advance({
    signerInstanceId: ownerB, ownershipEpoch: 2,
    expectedGeneration: 0, expectedDigest: digest0,
    nextDigest: digest1, operationId: "new-owner-advance",
  });
  assert.equal(accepted.newOwnershipEpoch, 2);
  const state = await backend.read(validatorKey(chainId, validatorPublicKey));
  assert.equal(state.owner, ownerB);
  assert.equal(state.ownershipEpoch, 2);
});

test("competing handoffs from one epoch have one winner", async () => {
  const { ownership, backend } = setup();
  await ownership.enroll({
    signerInstanceId: ownerA, initialJournalDigest: digest0,
    operationId: "enroll-a", approvalEvidence: "external-approval-a",
  });
  const results = await Promise.allSettled([
    ownership.handoff({
      oldSignerInstanceId: ownerA, newSignerInstanceId: ownerB,
      expectedOwnershipEpoch: 1, expectedJournalDigest: digest0,
      operationId: "handoff-b", approvalEvidence: "approval-b",
    }),
    ownership.handoff({
      oldSignerInstanceId: ownerA, newSignerInstanceId: "signer-c",
      expectedOwnershipEpoch: 1, expectedJournalDigest: digest0,
      operationId: "handoff-c", approvalEvidence: "approval-c",
    }),
  ]);
  assert.equal(results.filter((item) => item.status === "fulfilled").length, 1);
  assert.equal(results.filter((item) =>
    item.status === "rejected" && item.reason.code === "FENCING_HANDOFF_CONFLICT").length, 1);
  const state = await backend.read(validatorKey(chainId, validatorPublicKey));
  assert.equal(state.ownershipEpoch, 2);
  assert.ok([ownerB, "signer-c"].includes(state.owner));
});

test("backend outage fails closed and cannot authorize local takeover", async () => {
  const { ownership, backend } = setup();
  await ownership.enroll({
    signerInstanceId: ownerA, initialJournalDigest: digest0,
    operationId: "enroll-a", approvalEvidence: "external-approval-a",
  });
  backend.setAvailable(false);
  await assert.rejects(ownership.enroll({
    signerInstanceId: ownerB, initialJournalDigest: digest0,
    operationId: "takeover-after-timeout", approvalEvidence: "approval-b",
  }), { code: "WITNESS_BACKEND_UNAVAILABLE" });
  await assert.rejects(ownership.advance({
    signerInstanceId: ownerA, ownershipEpoch: 1,
    expectedGeneration: 0, expectedDigest: digest0,
    nextDigest: digest1, operationId: "advance-during-outage",
  }), { code: "WITNESS_BACKEND_UNAVAILABLE" });
});
