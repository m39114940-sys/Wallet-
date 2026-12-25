// Provider-neutral signer witness service.
// The supplied backend MUST provide linearizable reads and durable, serializable
// transactions. This module deliberately ships with no production backend.
import { createHash } from "node:crypto";

const HASH = /^[0-9a-f]{64}$/;
const CHAIN_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const INSTANCE_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const FINGERPRINT = /^[0-9a-f]{64}$/;

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function validIdentity(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("WITNESS_IDENTITY_INVALID");
  const keys = Object.keys(value).sort().join("|");
  const hasDeployment = value.deploymentId !== undefined;
  const expected = hasDeployment
    ? "chainId|deploymentId|signerInstanceId|validatorPublicKey"
    : "chainId|signerInstanceId|validatorPublicKey";
  if (keys !== expected ||
      !CHAIN_ID.test(value.chainId ?? "") ||
      !HASH.test(value.validatorPublicKey ?? "") ||
      !INSTANCE_ID.test(value.signerInstanceId ?? "") ||
      (hasDeployment && !INSTANCE_ID.test(value.deploymentId ?? ""))) {
    fail("WITNESS_IDENTITY_INVALID");
  }
  const result = {
    chainId: value.chainId,
    validatorPublicKey: value.validatorPublicKey,
    signerInstanceId: value.signerInstanceId,
  };
  if (hasDeployment) result.deploymentId = value.deploymentId;
  return Object.freeze(result);
}

function identityKey(identity) {
  // One durable witness record per validator, independent of signer process identity.
  return createHash("sha256").update(JSON.stringify([
    identity.chainId, identity.validatorPublicKey,
  ])).digest("hex");
}

function clientIdentityKey(identity) {
  // mTLS authorization remains bound to the exact provisioned signer instance.
  if (identity.deploymentId === undefined) {
    return createHash("sha256").update(JSON.stringify([
      identity.chainId, identity.validatorPublicKey, identity.signerInstanceId,
    ])).digest("hex");
  }
  return createHash("sha256").update(JSON.stringify([
    identity.chainId, identity.validatorPublicKey, identity.signerInstanceId,
    identity.deploymentId,
  ])).digest("hex");
}

function publicState(record, identity) {
  if (!record) return { ...identity, status: "unenrolled" };
  return {
    ...identity,
    status: record.status,
    generation: record.generation,
    journalDigest: record.journalDigest,
    lastCommittedSequence: record.lastCommittedSequence,
  };
}

function validateBackend(backend) {
  if (!backend || typeof backend.read !== "function" ||
      typeof backend.transact !== "function") {
    throw new TypeError("witness backend must implement read(key) and transact(key, callback)");
  }
}

function validateClients(clients) {
  if (!clients || typeof clients !== "object" || Array.isArray(clients)) {
    throw new TypeError("an explicit mTLS client fingerprint authorization map is required");
  }
  const entries = Object.entries(clients);
  if (entries.length === 0 || entries.some(([fingerprint, allowed]) =>
    !FINGERPRINT.test(fingerprint) || !Array.isArray(allowed) || allowed.length === 0 ||
    allowed.some((key) => typeof key !== "string" || !HASH.test(key)))) {
    throw new TypeError("client map must bind lowercase SHA-256 fingerprints to identity keys");
  }
  return new Map(entries.map(([fingerprint, keys]) => [fingerprint, new Set(keys)]));
}

function receipt({ operation, identity, oldGeneration, newGeneration,
  oldJournalDigest, newJournalDigest, auditSequence }) {
  const body = {
    operation, identity, oldGeneration, newGeneration,
    oldJournalDigest, newJournalDigest, auditSequence,
  };
  return Object.freeze({
    ...body,
    identity: Object.freeze({ ...identity }),
    receiptId: createHash("sha256").update(JSON.stringify([
      operation, identity.chainId, identity.validatorPublicKey, identity.signerInstanceId,
      oldGeneration, newGeneration, oldJournalDigest, newJournalDigest, auditSequence,
    ])).digest("hex"),
  });
}

// enroll -> seq 1 (generation 0); advance to g -> seq 2g; update-digest at g -> seq 2g + 1.
function sequenceFor(operation, generation) {
  if (operation === "enroll") return generation === 0 ? 1 : NaN;
  if (generation < 1) return NaN;
  if (operation === "advance") return 2 * generation;
  if (operation === "update-digest") return 2 * generation + 1;
  return NaN;
}

function validRecord(record, identity) {
  if (!record || typeof record !== "object" ||
      record.chainId !== identity.chainId ||
      record.validatorPublicKey !== identity.validatorPublicKey ||
      record.signerInstanceId !== identity.signerInstanceId ||
      !["enrolled", "revoked"].includes(record.status) ||
      !Number.isSafeInteger(record.generation) || record.generation < 0 ||
      !HASH.test(record.journalDigest ?? "") ||
      !Number.isSafeInteger(record.lastCommittedSequence) ||
      record.lastCommittedSequence !== sequenceFor(record.lastReceipt?.operation, record.generation)) {
    return false;
  }
  const last = record.lastReceipt;
  if (!last || typeof last !== "object" || Array.isArray(last) ||
      Object.keys(last).sort().join("|") !==
        "auditSequence|identity|newGeneration|newJournalDigest|oldGeneration|oldJournalDigest|operation|receiptId" ||
      !last.identity || typeof last.identity !== "object" || Array.isArray(last.identity) ||
      Object.keys(last.identity).sort().join("|") !== "chainId|signerInstanceId|validatorPublicKey" ||
      last.identity.chainId !== identity.chainId ||
      last.identity.validatorPublicKey !== identity.validatorPublicKey ||
      last.identity.signerInstanceId !== identity.signerInstanceId ||
      !HASH.test(last.receiptId ?? "") ||
      last.newGeneration !== record.generation ||
      last.newJournalDigest !== record.journalDigest ||
      last.auditSequence !== record.lastCommittedSequence) {
    return false;
  }
  const receiptBody = {
    operation: last.operation,
    identity: last.identity,
    oldGeneration: last.oldGeneration,
    newGeneration: last.newGeneration,
    oldJournalDigest: last.oldJournalDigest,
    newJournalDigest: last.newJournalDigest,
    auditSequence: last.auditSequence,
  };
  if (createHash("sha256").update(JSON.stringify([
    receiptBody.operation, identity.chainId, identity.validatorPublicKey, identity.signerInstanceId,
    receiptBody.oldGeneration, receiptBody.newGeneration,
    receiptBody.oldJournalDigest, receiptBody.newJournalDigest, receiptBody.auditSequence,
  ])).digest("hex") !== last.receiptId) {
    return false;
  }
  if (record.generation === 0) {
    return last.operation === "enroll" && last.oldGeneration === null &&
      last.oldJournalDigest === null && last.auditSequence === 1;
  }
  if (last.operation === "update-digest") {
    return last.oldGeneration === record.generation &&
      HASH.test(last.oldJournalDigest ?? "") &&
      last.oldJournalDigest !== last.newJournalDigest;
  }
  return last.operation === "advance" &&
    last.oldGeneration === record.generation - 1 &&
    HASH.test(last.oldJournalDigest ?? "");
}

export function createSignerWitnessService({
  backend,
  clients,
  authorizeEnrollment,
}) {
  validateBackend(backend);
  const authorizedClients = validateClients(clients);
  if (typeof authorizeEnrollment !== "function") {
    throw new TypeError("an independent operator enrollment authorization callback is required");
  }

  function authorize(fingerprint, identity) {
    if (typeof fingerprint !== "string" || !authorizedClients.get(fingerprint)?.has(clientIdentityKey(identity))) {
      fail("WITNESS_UNAUTHORIZED");
    }
  }

  async function read({ clientFingerprint, request }) {
    const identity = validIdentity(request?.identity);
    authorize(clientFingerprint, identity);
    const record = await backend.read(identityKey(identity));
    if (record !== null) {
      if (record.chainId !== identity.chainId ||
          record.validatorPublicKey !== identity.validatorPublicKey) {
        fail("WITNESS_BACKEND_STATE_INVALID");
      }
      if (record.signerInstanceId !== identity.signerInstanceId) {
        fail("WITNESS_OWNER_MISMATCH");
      }
      if (!validRecord(record, identity)) fail("WITNESS_BACKEND_STATE_INVALID");
    }
    return { state: publicState(record, identity) };
  }

  async function enroll({ clientFingerprint, request }) {
    const identity = validIdentity(request?.identity);
    authorize(clientFingerprint, identity);
    if (request.expectedAbsent !== true || !HASH.test(request.initialJournalDigest ?? "") ||
        typeof request.approval !== "string" || request.approval.length < 16 ||
        request.approval.length > 4096) {
      fail("WITNESS_ENROLLMENT_INVALID");
    }
    // Resolve an exact retry before invoking the operator approval ceremony.
    // Approval callbacks may be one-shot or externally audited; an already committed,
    // identical enrollment must remain idempotent without consuming approval twice.
    const existing = await backend.read(identityKey(identity));
    if (existing !== null) {
      if (existing.chainId !== identity.chainId ||
          existing.validatorPublicKey !== identity.validatorPublicKey) {
        fail("WITNESS_BACKEND_STATE_INVALID");
      }
      if (existing.signerInstanceId !== identity.signerInstanceId) fail("WITNESS_OWNER_MISMATCH");
      if (!validRecord(existing, identity)) fail("WITNESS_BACKEND_STATE_INVALID");
      if (existing.status === "enrolled" && existing.generation === 0 &&
          existing.journalDigest === request.initialJournalDigest &&
          existing.lastReceipt?.operation === "enroll") {
        return { receipt: existing.lastReceipt };
      }
      fail("WITNESS_ALREADY_ENROLLED");
    }

    const approved = await authorizeEnrollment({
      clientFingerprint, identity, approval: request.approval,
    });
    if (approved !== true) fail("WITNESS_UNAUTHORIZED");

    return backend.transact(identityKey(identity), (current) => {
      if (current !== null) {
        if (current.chainId !== identity.chainId ||
            current.validatorPublicKey !== identity.validatorPublicKey) {
          fail("WITNESS_BACKEND_STATE_INVALID");
        }
        if (current.signerInstanceId !== identity.signerInstanceId) fail("WITNESS_OWNER_MISMATCH");
        if (!validRecord(current, identity)) fail("WITNESS_BACKEND_STATE_INVALID");
        if (current.status === "enrolled" && current.generation === 0 &&
            current.journalDigest === request.initialJournalDigest &&
            current.lastReceipt?.operation === "enroll") {
          return { nextState: current, result: { receipt: current.lastReceipt } };
        }
        fail("WITNESS_ALREADY_ENROLLED");
      }
      const nextReceipt = receipt({
        operation: "enroll", identity, oldGeneration: null, newGeneration: 0,
        oldJournalDigest: null, newJournalDigest: request.initialJournalDigest,
        auditSequence: 1,
      });
      const nextState = {
        ...identity, status: "enrolled", generation: 0,
        journalDigest: request.initialJournalDigest,
        lastCommittedSequence: 1, lastReceipt: nextReceipt,
      };
      return { nextState, result: { receipt: nextReceipt } };
    });
  }

  async function advance({ clientFingerprint, request }) {
    const identity = validIdentity(request?.identity);
    authorize(clientFingerprint, identity);
    const { expectedGeneration, expectedDigest, nextGeneration, nextDigest } = request;
    if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0 ||
        !Number.isSafeInteger(nextGeneration) || nextGeneration !== expectedGeneration + 1 ||
        !HASH.test(expectedDigest ?? "") || !HASH.test(nextDigest ?? "")) {
      fail("WITNESS_ADVANCE_INVALID");
    }

    return backend.transact(identityKey(identity), (current) => {
      if (current !== null && current.signerInstanceId !== identity.signerInstanceId) {
        fail("WITNESS_OWNER_MISMATCH");
      }
      if (!validRecord(current, identity)) fail("WITNESS_UNENROLLED");
      if (current.status === "revoked") fail("WITNESS_REVOKED");

      // Resolve an exact retry after a lost HTTP response without incrementing twice.
      const previous = current.lastReceipt;
      if (current.generation === nextGeneration && current.journalDigest === nextDigest &&
          previous?.operation === "advance" &&
          previous.oldGeneration === expectedGeneration &&
          previous.oldJournalDigest === expectedDigest) {
        return { nextState: current, result: { receipt: previous } };
      }
      if (current.generation !== expectedGeneration || current.journalDigest !== expectedDigest) {
        fail("WITNESS_CAS_CONFLICT");
      }
      // An intent (advance) must be settled by its digest-only update before the next one.
      if (previous?.operation === "advance") fail("WITNESS_DIGEST_UPDATE_PENDING");
      const nextReceipt = receipt({
        operation: "advance", identity,
        oldGeneration: expectedGeneration, newGeneration: nextGeneration,
        oldJournalDigest: expectedDigest, newJournalDigest: nextDigest,
        auditSequence: sequenceFor("advance", nextGeneration),
      });
      const nextState = {
        ...current, generation: nextGeneration, journalDigest: nextDigest,
        lastCommittedSequence: nextReceipt.auditSequence,
        lastReceipt: nextReceipt,
      };
      return { nextState, result: { receipt: nextReceipt } };
    });
  }

  async function updateDigest({ clientFingerprint, request }) {
    const identity = validIdentity(request?.identity);
    authorize(clientFingerprint, identity);
    const { expectedGeneration, expectedDigest, nextDigest } = request;
    if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 1 ||
        !HASH.test(expectedDigest ?? "") || !HASH.test(nextDigest ?? "") ||
        nextDigest === expectedDigest) {
      fail("WITNESS_DIGEST_UPDATE_INVALID");
    }

    return backend.transact(identityKey(identity), (current) => {
      if (current !== null && current.signerInstanceId !== identity.signerInstanceId) {
        fail("WITNESS_OWNER_MISMATCH");
      }
      if (!validRecord(current, identity)) fail("WITNESS_UNENROLLED");
      if (current.status === "revoked") fail("WITNESS_REVOKED");

      const previous = current.lastReceipt;
      // Exact retry after a lost response: return the committed receipt unchanged.
      if (current.generation === expectedGeneration && current.journalDigest === nextDigest &&
          previous?.operation === "update-digest" &&
          previous.oldGeneration === expectedGeneration &&
          previous.oldJournalDigest === expectedDigest) {
        return { nextState: current, result: { receipt: previous } };
      }
      if (current.generation !== expectedGeneration || current.journalDigest !== expectedDigest) {
        fail("WITNESS_CAS_CONFLICT");
      }
      // Generation never moves here, and only one digest update follows each advance.
      if (previous?.operation !== "advance") fail("WITNESS_DIGEST_UPDATE_NOT_ALLOWED");
      const nextReceipt = receipt({
        operation: "update-digest", identity,
        oldGeneration: expectedGeneration, newGeneration: expectedGeneration,
        oldJournalDigest: expectedDigest, newJournalDigest: nextDigest,
        auditSequence: sequenceFor("update-digest", expectedGeneration),
      });
      const nextState = {
        ...current, journalDigest: nextDigest,
        lastCommittedSequence: nextReceipt.auditSequence,
        lastReceipt: nextReceipt,
      };
      return { nextState, result: { receipt: nextReceipt } };
    });
  }

  return Object.freeze({ read, enroll, advance, updateDigest });
}
