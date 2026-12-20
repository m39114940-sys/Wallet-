// Durable-evidence gate in front of the Witness v2 signing path.
//
// reconcileSignerStartup() proves that the four startup sources agree and returns a
// reconciliation digest. That verdict protects a signer only if it outlives the process:
// a restart that loses the verdict, or a durable store that still holds an older one, would
// let a rolled-back signer open on evidence the witness has already superseded. This module
// is the decision point. Signing opens only when the verdict was written to a durable store
// and read back identical, and when that store holds no newer or conflicting record for the
// same signer scope.
//
// The store is injected and must be append-only for the caller's threat model; the gate
// performs no I/O of its own. It does not change the consensus or signing protocol: it only
// decides whether the existing pipeline may start.
import { createHash } from "node:crypto";

const HASH = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const RECORD_KEYS = [
  "chainId", "openedAt", "reconciliationDigest", "signerDigest", "signerGeneration",
  "signerInstanceId", "signerRecordCount", "validator", "version", "witnessHeight",
].sort().join("|");

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function canonical(record) {
  return JSON.stringify([
    "SNN-WITNESS-STARTUP-EVIDENCE-v1",
    record.version,
    record.chainId,
    record.validator,
    record.signerInstanceId,
    record.reconciliationDigest,
    record.signerGeneration,
    record.signerRecordCount,
    record.signerDigest,
    record.witnessHeight,
    record.openedAt,
  ]);
}

export function startupEvidenceDigest(record) {
  return createHash("sha256").update(canonical(record), "utf8").digest("hex");
}

function snapshotReconciliation(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail("STARTUP_EVIDENCE_RECONCILIATION_INVALID");
  }
  if (value.status !== "reconciled" || value.signingAllowed !== true) {
    fail("STARTUP_EVIDENCE_RECONCILIATION_REFUSED");
  }
  const source = {
    chainId: value.chainId,
    validator: value.validator,
    signerInstanceId: value.signerInstanceId,
    reconciliationDigest: value.reconciliationDigest,
    signerDigest: value.signerDigest,
    signerGeneration: value.signerGeneration,
    signerRecordCount: value.signerRecordCount,
    witnessHeight: value.witnessHeight,
  };
  if (!ID.test(source.chainId ?? "") || !HASH.test(source.validator ?? "") ||
      !ID.test(source.signerInstanceId ?? "")) {
    fail("STARTUP_EVIDENCE_RECONCILIATION_INVALID");
  }
  if (!HASH.test(source.reconciliationDigest ?? "") || !HASH.test(source.signerDigest ?? "")) {
    fail("STARTUP_EVIDENCE_RECONCILIATION_INVALID");
  }
  if (!Number.isSafeInteger(source.signerGeneration) || source.signerGeneration < 0 ||
      source.signerRecordCount !== source.signerGeneration) {
    fail("STARTUP_EVIDENCE_RECONCILIATION_INVALID");
  }
  if (!Number.isSafeInteger(source.witnessHeight) || source.witnessHeight < 1) {
    fail("STARTUP_EVIDENCE_RECONCILIATION_INVALID");
  }
  return source;
}

function snapshotRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).sort().join("|") !== RECORD_KEYS) {
    fail("STARTUP_EVIDENCE_RECORD_INVALID");
  }
  if (value.version !== 1 || !ID.test(value.chainId ?? "") || !HASH.test(value.validator ?? "") ||
      !ID.test(value.signerInstanceId ?? "") || !HASH.test(value.reconciliationDigest ?? "") ||
      !HASH.test(value.signerDigest ?? "") ||
      !Number.isSafeInteger(value.signerGeneration) || value.signerGeneration < 0 ||
      value.signerRecordCount !== value.signerGeneration ||
      !Number.isSafeInteger(value.witnessHeight) || value.witnessHeight < 1 ||
      !Number.isSafeInteger(value.openedAt) || value.openedAt < 0) {
    fail("STARTUP_EVIDENCE_RECORD_INVALID");
  }
  return value;
}

export async function openSigningOnDurableEvidence({ reconciliation, store, now = Date.now() } = {}) {
  const source = snapshotReconciliation(reconciliation);
  if (!store || typeof store !== "object" || typeof store.append !== "function" ||
      typeof store.latest !== "function") {
    fail("STARTUP_EVIDENCE_STORE_INVALID");
  }
  if (!Number.isSafeInteger(now) || now < 0) fail("STARTUP_EVIDENCE_CLOCK_INVALID");
  const scope = source.chainId + "|" + source.validator + "|" + source.signerInstanceId;

  let prior;
  try {
    prior = await store.latest(scope);
  } catch {
    fail("STARTUP_EVIDENCE_READ_FAILED");
  }
  if (prior !== null && prior !== undefined) {
    const held = snapshotRecord(prior);
    if (held.signerGeneration > source.signerGeneration) fail("STARTUP_EVIDENCE_ROLLBACK");
    if (held.signerGeneration === source.signerGeneration) {
      if (held.reconciliationDigest !== source.reconciliationDigest) fail("STARTUP_EVIDENCE_CONFLICT");
      return Object.freeze({
        signingOpen: true,
        resumed: true,
        evidence: Object.freeze({ ...held }),
        evidenceDigest: startupEvidenceDigest(held),
      });
    }
  }

  const record = Object.freeze({
    version: 1,
    chainId: source.chainId,
    validator: source.validator,
    signerInstanceId: source.signerInstanceId,
    reconciliationDigest: source.reconciliationDigest,
    signerGeneration: source.signerGeneration,
    signerRecordCount: source.signerRecordCount,
    signerDigest: source.signerDigest,
    witnessHeight: source.witnessHeight,
    openedAt: now,
  });

  try {
    await store.append(record);
  } catch {
    fail("STARTUP_EVIDENCE_WRITE_FAILED");
  }
  let readBack;
  try {
    readBack = await store.latest(scope);
  } catch {
    fail("STARTUP_EVIDENCE_READ_FAILED");
  }
  if (readBack === null || readBack === undefined) fail("STARTUP_EVIDENCE_NOT_DURABLE");
  const stored = snapshotRecord(readBack);
  if (startupEvidenceDigest(stored) !== startupEvidenceDigest(record)) {
    fail("STARTUP_EVIDENCE_NOT_DURABLE");
  }
  return Object.freeze({
    signingOpen: true,
    resumed: false,
    evidence: record,
    evidenceDigest: startupEvidenceDigest(record),
  });
}
