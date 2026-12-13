import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

// Executable reference model only. It is not imported by node startup or any
// signing path. It demonstrates fail-closed reconciliation requirements; it
// does not establish durable storage, independent witness trust, or key fencing.

const chainId = "snn-startup-reconciliation-reference";
const validator = "a".repeat(64);
const hash = (value) => createHash("sha256").update(value).digest("hex");
const identity = Object.freeze({ chainId, validator });

function error(code) {
  const result = new Error(code);
  result.code = code;
  throw result;
}

function snapshotToken(source) {
  return hash(JSON.stringify({
    identity: source.identity,
    generation: source.generation,
    digest: source.digest,
    complete: source.complete,
    freshness: source.freshness,
    records: source.records,
    tipHeight: source.tipHeight,
    tipHash: source.tipHash,
  }));
}

function assertSource(source, name) {
  if (!source || source.available !== true) error(`RECONCILE_${name}_UNAVAILABLE`);
  if (source.identity?.chainId !== chainId || source.identity?.validator !== validator) {
    error(`RECONCILE_${name}_IDENTITY_MISMATCH`);
  }
  if (source.complete !== true) error(`RECONCILE_${name}_INCOMPLETE`);
  if (!Number.isSafeInteger(source.generation) || source.generation < 0 ||
      !/^[a-f0-9]{64}$/.test(source.digest ?? "") ||
      !Array.isArray(source.records)) {
    error(`RECONCILE_${name}_MALFORMED`);
  }
  if (source.digest !== hash(JSON.stringify(source.records))) {
    error(`RECONCILE_${name}_DIGEST_MISMATCH`);
  }
}
function witnessToken(witness) {
  return hash(JSON.stringify(witness));
}

function recordMap(records, name) {
  const map = new Map();
  for (const record of records) {
    if (!record || typeof record.tuple !== "string" || !record.tuple ||
        typeof record.envelope !== "string" || !record.envelope ||
        !["intent", "signed"].includes(record.status) ||
        map.has(record.tuple)) {
      error(`RECONCILE_${name}_RECORD_INVALID`);
    }
    map.set(record.tuple, record);
  }
  return map;
}

function sameRecord(left, right) {
  return left.tuple === right.tuple &&
    left.envelope === right.envelope &&
    left.status === right.status &&
    (left.signature ?? null) === (right.signature ?? null);
}

/**
 * Inputs are immutable observations plus readCurrent() callbacks that obtain
 * fresh source tokens after comparison. verifySignature must perform real
 * cryptographic verification in a production implementation.
 */
export async function reconcileStartupReference({
  chainReplay, nodeSafety, signerHistory, witness, readCurrent, verifySignature, verifyWitness,
}) {
  assertSource(chainReplay, "CHAIN");
  assertSource(nodeSafety, "NODE_JOURNAL");
  assertSource(signerHistory, "SIGNER_HISTORY");

  if (!witness || witness.available !== true || witness.fresh !== true ||
      witness.identity?.chainId !== chainId || witness.identity?.validator !== validator ||
      witness.signerGeneration !== signerHistory.generation ||
      witness.signerDigest !== signerHistory.digest) {
    error("RECONCILE_WITNESS_NOT_FRESH");
  }
  if (typeof verifyWitness !== "function" || !(await verifyWitness(witness))) {
    error("RECONCILE_WITNESS_PROOF_INVALID");
  }
  if (!Number.isSafeInteger(chainReplay.tipHeight) || chainReplay.tipHeight < 0 ||
      !/^[a-f0-9]{64}$/.test(chainReplay.tipHash ?? "")) {
    error("RECONCILE_CHAIN_TIP_INVALID");
  }
  if (typeof verifySignature !== "function" || typeof readCurrent !== "function") {
    error("RECONCILE_VERIFIER_OR_READER_MISSING");
  }

  const tokens = {
    witness: witnessToken(witness),
    chain: snapshotToken(chainReplay),
    node: snapshotToken(nodeSafety),
    signer: snapshotToken(signerHistory),
  };
  const nodeRecords = recordMap(nodeSafety.records, "NODE");
  const signerRecords = recordMap(signerHistory.records, "SIGNER");
  if (nodeRecords.size !== signerRecords.size) error("RECONCILE_RECORD_SET_MISMATCH");

  for (const [tuple, nodeRecord] of nodeRecords) {
    const signerRecord = signerRecords.get(tuple);
    if (!signerRecord || !sameRecord(nodeRecord, signerRecord)) {
      error("RECONCILE_RECORD_CONFLICT");
    }
    if (signerRecord.status === "signed") {
      if (typeof signerRecord.signature !== "string" || !signerRecord.signature ||
          !(await verifySignature(signerRecord.envelope, signerRecord.signature, validator))) {
        error("RECONCILE_SIGNATURE_INVALID");
      }
    } else if (signerRecord.signature != null) {
      error("RECONCILE_INTENT_HAS_SIGNATURE");
    }
  }

  const chainRecords = recordMap(chainReplay.records, "CHAIN");
  for (const [tuple, committed] of chainRecords) {
    const local = nodeRecords.get(tuple);
    if (!local || !sameRecord(local, committed) || local.status !== "signed") {
      error("RECONCILE_CHAIN_JOURNAL_CONFLICT");
    }
  }

  const current = await readCurrent();
  if (!current || current.witness !== tokens.witness || current.chain !== tokens.chain ||
      current.node !== tokens.node || current.signer !== tokens.signer) {
    error("RECONCILE_SOURCE_CHANGED_DURING_CHECK");
  }

  return Object.freeze({
    status: "reference-ready",
    chainId,
    validator,
    chainTipHeight: chainReplay.tipHeight,
    chainTipHash: chainReplay.tipHash,
    nodeGeneration: nodeSafety.generation,
    signerGeneration: signerHistory.generation,
    signerDigest: signerHistory.digest,
    witnessed: true,
    recordCount: nodeRecords.size,
  });
}

function source(records, generation = 7, freshness = "local") {
  return {
    available: true, identity, generation,
    digest: hash(JSON.stringify(records)), complete: true, freshness, records: structuredClone(records),
  };
}

function fixture() {
  const intent = { tuple: "chain|validator|12|0|prevote", envelope: "canonical-v1", status: "intent" };
  const signed = { tuple: "chain|validator|11|0|precommit", envelope: "canonical-v2", status: "signed", signature: "verified-signature" };
  const records = [intent, signed];
  const chainReplay = { ...source([signed]), tipHeight: 11, tipHash: "b".repeat(64) };
  const nodeSafety = source(records, 3);
  const signerHistory = source(records, 7, "unproven-local");
  const witness = {
    available: true, fresh: true, identity,
    signerGeneration: signerHistory.generation, signerDigest: signerHistory.digest,
    proof: "verified-witness-proof",
  };
  const readCurrent = async () => ({
    witness: witnessToken(witness),
    chain: snapshotToken(chainReplay),
    node: snapshotToken(nodeSafety),
    signer: snapshotToken(signerHistory),
  });
  return { chainReplay, nodeSafety, signerHistory, witness, readCurrent };
}

test("matching complete snapshots and fresh witness produce a reference receipt", async () => {
  const input = fixture();
  const receipt = await reconcileStartupReference({
    ...input,
    verifyWitness: async (candidate) => candidate.proof === "verified-witness-proof",
    verifySignature: async (message, signature, key) =>
      message === "canonical-v2" && signature === "verified-signature" && key === validator,
  });
  assert.equal(receipt.status, "reference-ready");
  assert.equal(receipt.recordCount, 2);
});

test("missing source fails closed", async () => {
  const input = fixture();
  input.signerHistory.available = false;
  await assert.rejects(
    reconcileStartupReference({ ...input, verifyWitness: async (candidate) => candidate.proof === "verified-witness-proof",
      verifySignature: async () => true }),
    { code: "RECONCILE_SIGNER_HISTORY_UNAVAILABLE" },
  );
});

test("incomplete history is never treated as an empty or complete view", async () => {
  const input = fixture();
  input.signerHistory.complete = false;
  await assert.rejects(
    reconcileStartupReference({ ...input, verifyWitness: async (candidate) => candidate.proof === "verified-witness-proof",
      verifySignature: async () => true }),
    { code: "RECONCILE_SIGNER_HISTORY_INCOMPLETE" },
  );
});

test("stale or mismatched witness generation fails closed", async () => {
  const input = fixture();
  input.witness.signerGeneration -= 1;
  await assert.rejects(
    reconcileStartupReference({ ...input, verifyWitness: async (candidate) => candidate.proof === "verified-witness-proof",
      verifySignature: async () => true }),
    { code: "RECONCILE_WITNESS_NOT_FRESH" },
  );
});

test("same tuple with different envelope is a hard conflict", async () => {
  const input = fixture();
  input.signerHistory.records[0] = { ...input.signerHistory.records[0], envelope: "different-target" };
  input.signerHistory.digest = hash(JSON.stringify(input.signerHistory.records));
  input.witness.signerDigest = input.signerHistory.digest;
  await assert.rejects(
    reconcileStartupReference({ ...input, verifyWitness: async (candidate) => candidate.proof === "verified-witness-proof",
      verifySignature: async () => true }),
    { code: "RECONCILE_RECORD_CONFLICT" },
  );
});

test("invalid signed-record signature fails closed", async () => {
  const input = fixture();
  await assert.rejects(
    reconcileStartupReference({ ...input, verifyWitness: async (candidate) => candidate.proof === "verified-witness-proof",
      verifySignature: async () => false }),
    { code: "RECONCILE_SIGNATURE_INVALID" },
  );
});

test("malformed replay-verified chain tip fails closed", async () => {
  const input = fixture();
  input.chainReplay.tipHash = "not-a-block-hash";
  await assert.rejects(
    reconcileStartupReference({
      ...input,
      verifyWitness: async (candidate) => candidate.proof === "verified-witness-proof",
      verifySignature: async () => true,
    }),
    { code: "RECONCILE_CHAIN_TIP_INVALID" },
  );
});

test("a forged witness proof fails closed", async () => {
  const input = fixture();
  await assert.rejects(
    reconcileStartupReference({
      ...input,
      verifyWitness: async () => false,
      verifySignature: async () => true,
    }),
    { code: "RECONCILE_WITNESS_PROOF_INVALID" },
  );
});

test("a source digest that does not cover its records fails closed", async () => {
  const input = fixture();
  input.signerHistory.records[0].envelope = "tampered-without-new-digest";
  await assert.rejects(
    reconcileStartupReference({
      ...input,
      verifyWitness: async (candidate) => candidate.proof === "verified-witness-proof",
      verifySignature: async () => true,
    }),
    { code: "RECONCILE_SIGNER_HISTORY_DIGEST_MISMATCH" },
  );
});

test("witness state changing during reconciliation invalidates the observation", async () => {
  const input = fixture();
  const readCurrent = async () => ({
    witness: "changed-witness-state",
    chain: snapshotToken(input.chainReplay),
    node: snapshotToken(input.nodeSafety),
    signer: snapshotToken(input.signerHistory),
  });
  await assert.rejects(
    reconcileStartupReference({
      ...input, readCurrent,
      verifyWitness: async (candidate) => candidate.proof === "verified-witness-proof",
      verifySignature: async () => true,
    }),
    { code: "RECONCILE_SOURCE_CHANGED_DURING_CHECK" },
  );
});

test("a source mutation during reconciliation invalidates the observation", async () => {
  const input = fixture();
  const readCurrent = async () => ({
    chain: "changed-chain-snapshot",
    node: snapshotToken(input.nodeSafety),
    signer: snapshotToken(input.signerHistory),
  });
  await assert.rejects(
    reconcileStartupReference({
      ...input, readCurrent,
      verifyWitness: async (candidate) => candidate.proof === "verified-witness-proof",
      verifySignature: async () => true,
    }),
    { code: "RECONCILE_SOURCE_CHANGED_DURING_CHECK" },
  );
});

test("a chain record absent from the safety journals is a conflict", async () => {
  const input = fixture();
  input.chainReplay.records.push({
    tuple: "chain|validator|10|0|proposal",
    envelope: "untracked",
    status: "signed",
    signature: "sig",
  });
  input.chainReplay.digest = hash(JSON.stringify(input.chainReplay.records));
  await assert.rejects(
    reconcileStartupReference({ ...input, verifyWitness: async (candidate) => candidate.proof === "verified-witness-proof",
      verifySignature: async () => true }),
    { code: "RECONCILE_CHAIN_JOURNAL_CONFLICT" },
  );
});
