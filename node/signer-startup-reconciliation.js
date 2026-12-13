import { createHash, randomBytes } from "node:crypto";
import { proposalMessage, voteMessage, NIL } from "../chain/core.js";
import { canonicalJson, verifyText } from "../chain/crypto.js";
import {
  assertWitnessProofMatchesHeader,
  verifyWitnessCommitProof,
  verifyWitnessRecordProof,
} from "./signer-witness-record-proof.js";

const HASH = /^[a-f0-9]{64}$/;
const SIGNATURE = /^[a-f0-9]{128}$/;
const OPERATIONS = new Set(["proposal", "prevote", "precommit"]);
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

const COMMITMENT_HASH = /^[0-9a-f]{64}$/;
function commitmentBytes(value, name) {
  if (typeof value !== "string" || !COMMITMENT_HASH.test(value)) fail(`STARTUP_COMMITMENT_${name.toUpperCase()}_INVALID`);
  return Buffer.from(value, "hex");
}
function commitmentUint64(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) fail(`STARTUP_COMMITMENT_${name.toUpperCase()}_INVALID`);
  const out = Buffer.alloc(8);
  out.writeBigUInt64BE(BigInt(value));
  return out;
}
function commitmentField(value, name) {
  if (typeof value !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(value)) {
    fail(`STARTUP_COMMITMENT_${name.toUpperCase()}_INVALID`);
  }
  const raw = Buffer.from(value, "ascii");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(raw.length);
  return Buffer.concat([length, raw]);
}

/**
 * Canonical byte encoding for Witness reconciliation v1.
 * signerGeneration is the append-only journal record count; signerDigest also
 * commits status changes such as intent -> signed when the count is unchanged.
 */
export function computeStartupReconciliationDigest(value) {
  if (!value || value.version !== 1 ||
      value.signerGeneration !== value.signerRecordCount ||
      !Number.isSafeInteger(value.committedHeight) ||
      (value.committedHeight === 0 ? value.committedHash !== null : !COMMITMENT_HASH.test(value.committedHash ?? ""))) {
    fail("STARTUP_COMMITMENT_SCHEMA_INVALID");
  }
  const validator = commitmentBytes(value.validator, "validator");
  const parts = [
    Buffer.from([0, 1]),
    commitmentField(value.chainId, "chain_id"),
    validator,
    commitmentField(value.signerInstanceId, "signer_instance_id"),
    commitmentBytes(value.genesisHash, "genesis_hash"),
    commitmentUint64(value.chainGeneration, "chain_generation"),
    commitmentBytes(value.chainDigest, "chain_digest"),
    commitmentBytes(value.chainRecordsDigest, "chain_records_digest"),
    commitmentUint64(value.chainTipHeight, "chain_tip_height"),
    commitmentBytes(value.chainTipHash, "chain_tip_hash"),
    commitmentUint64(value.nodeSafetyGeneration, "node_safety_generation"),
    commitmentBytes(value.nodeSafetyDigest, "node_safety_digest"),
    commitmentBytes(value.nodeSafetyRecordsDigest, "node_safety_records_digest"),
    commitmentUint64(value.nodeSafetyHeight, "node_safety_height"),
    commitmentUint64(value.committedHeight, "committed_height"),
    value.committedHeight === 0
      ? Buffer.from([0])
      : Buffer.concat([Buffer.from([1]), commitmentBytes(value.committedHash, "committed_hash")]),
    commitmentUint64(value.signerGeneration, "signer_generation"),
    commitmentBytes(value.signerDigest, "signer_digest"),
    commitmentBytes(value.signerRecordsDigest, "signer_records_digest"),
    commitmentUint64(value.signerRecordCount, "signer_record_count"),
    commitmentBytes(value.challenge, "challenge"),
  ];
  if (parts.at(-1).every((byte) => byte === 0)) fail("STARTUP_COMMITMENT_CHALLENGE_INVALID");
  return sha256(Buffer.concat([
    Buffer.from("SNN-WITNESS-STARTUP-RECONCILIATION-v1", "ascii"),
    ...parts,
  ]));
}

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function tupleOf(envelope) {
  return [envelope.chainId, envelope.validator, envelope.height, envelope.round, envelope.operation].join("|");
}

function tupleFromMessage(message, chainId, validator) {
  if (typeof message !== "string") fail("STARTUP_SOURCE_RECORD_MESSAGE_INVALID");
  const parts = message.split("|");
  let height;
  let round;
  let operation;
  if (parts.length === 6 && parts[0] === "SNN-PROPOSAL-v1") {
    [, , height, round] = parts;
    operation = "proposal";
  } else if (parts.length === 6 && parts[0] === "SNN-VOTE-v1") {
    [, , operation, height, round] = parts;
  } else {
    fail("STARTUP_SOURCE_RECORD_MESSAGE_INVALID");
  }
  const parse = (value) => /^(0|[1-9][0-9]*)$/.test(value) && Number.isSafeInteger(Number(value));
  if (parts[1] !== chainId || !OPERATIONS.has(operation) ||
      !parse(height) || Number(height) < 1 || !parse(round)) {
    fail("STARTUP_SOURCE_RECORD_MESSAGE_INVALID");
  }
  if (operation === "proposal") {
    const polkaRound = parts[4];
    if (!(polkaRound === "-1" || parse(polkaRound)) ||
        Number(polkaRound) >= Number(round) || !HASH.test(parts[5])) {
      fail("STARTUP_SOURCE_RECORD_MESSAGE_INVALID");
    }
  } else if (!(parts[5] === NIL || HASH.test(parts[5]))) {
    fail("STARTUP_SOURCE_RECORD_MESSAGE_INVALID");
  }
  return [chainId, validator, Number(height), Number(round), operation].join("|");
}

function expectedMessage(envelope, chainId, validator) {
  const expectedKeys = envelope?.operation === "proposal"
    ? "chainId|height|operation|polkaRound|round|targetHash|validator|version"
    : "chainId|height|operation|round|targetHash|validator|version";
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope) ||
      Object.keys(envelope).sort().join("|") !== expectedKeys ||
      envelope.version !== 1 || envelope.chainId !== chainId || envelope.validator !== validator ||
      !Number.isSafeInteger(envelope.height) || envelope.height < 1 ||
      !Number.isSafeInteger(envelope.round) || envelope.round < 0 ||
      !OPERATIONS.has(envelope.operation)) {
    fail("STARTUP_SIGNER_ENVELOPE_INVALID");
  }
  if (envelope.operation === "proposal") {
    if (!Number.isSafeInteger(envelope.polkaRound) || envelope.polkaRound < -1 ||
        envelope.polkaRound >= envelope.round || !HASH.test(envelope.targetHash ?? "")) {
      fail("STARTUP_SIGNER_ENVELOPE_INVALID");
    }
    return proposalMessage(chainId, envelope.height, envelope.round, envelope.polkaRound, envelope.targetHash);
  }
  if (envelope.polkaRound !== undefined ||
      !(envelope.targetHash === NIL || HASH.test(envelope.targetHash ?? ""))) {
    fail("STARTUP_SIGNER_ENVELOPE_INVALID");
  }
  return voteMessage(chainId, envelope.operation, envelope.height, envelope.round, envelope.targetHash);
}

async function readCompleteSignerHistory(journal, chainId, validator, challenge) {
  const records = [];
  const seenTuples = new Set();
  const seenCursors = new Set();
  let cursor = null;
  let digest = null;
  let recordCount = null;

  for (;;) {
    let page;
    try {
      page = journal.historySnapshot({ challenge, maxRecords: 256, cursor });
    } catch {
      fail("STARTUP_SIGNER_HISTORY_UNAVAILABLE");
    }
    if (!page || page.version !== 1 || page.chainId !== chainId || page.validator !== validator ||
        page.challenge !== challenge || page.freshness !== "unproven-local" ||
        !Number.isSafeInteger(page.recordCount) || page.recordCount < 0 || page.recordCount > 10_000 ||
        !Number.isSafeInteger(page.offset) || page.offset !== records.length ||
        !Number.isSafeInteger(page.returnedCount) || !Array.isArray(page.records) ||
        page.returnedCount !== page.records.length || typeof page.complete !== "boolean" ||
        !HASH.test(page.stateDigest ?? "")) {
      fail("STARTUP_SIGNER_HISTORY_INVALID");
    }
    if (digest === null) {
      digest = page.stateDigest;
      recordCount = page.recordCount;
    } else if (digest !== page.stateDigest || recordCount !== page.recordCount) {
      fail("STARTUP_SIGNER_HISTORY_CHANGED");
    }

    for (const record of page.records) {
      const envelope = record?.envelope;
      const message = expectedMessage(envelope, chainId, validator);
      const tuple = tupleOf(envelope);
      if (!record || record.message !== message ||
          record.requestId !== sha256(canonicalJson(envelope)) ||
          !["intent", "signed"].includes(record.status) ||
          (record.status === "signed" && !SIGNATURE.test(record.signature ?? "")) ||
          (record.status === "intent" && record.signature !== undefined) ||
          seenTuples.has(tuple)) {
        fail("STARTUP_SIGNER_HISTORY_RECORD_INVALID");
      }
      seenTuples.add(tuple);
      if (record.status === "signed") {
        let signatureValid = false;
        try { signatureValid = await verifyText(validator, message, record.signature); } catch {}
        if (!signatureValid) fail("STARTUP_SIGNER_HISTORY_SIGNATURE_INVALID");
      }
      records.push(Object.freeze({
        tuple,
        message,
        status: record.status,
        signature: record.status === "signed" ? record.signature : null,
      }));
    }

    if (records.length > 10_000) fail("STARTUP_SIGNER_HISTORY_TOO_LARGE");
    if (page.complete) {
      if (page.nextCursor !== null || records.length !== recordCount) {
        fail("STARTUP_SIGNER_HISTORY_INCOMPLETE");
      }
      break;
    }
    if (typeof page.nextCursor !== "string" || !page.nextCursor || seenCursors.has(page.nextCursor) ||
        page.records.length === 0) {
      fail("STARTUP_SIGNER_HISTORY_CURSOR_INVALID");
    }
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }

  return Object.freeze({
    generation: recordCount,
    digest,
    recordCount,
    records: Object.freeze(records),
    recordsDigest: recordsDigest(records),
  });
}

function recordsDigest(records) {
  const normalized = records.map((record) => [
    record.tuple, record.message, record.status, record.signature ?? null,
  ]).sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  return sha256(JSON.stringify(normalized));
}

function validateSource(source, name, chainId, validator) {
  if (!source || source.available !== true) fail(`STARTUP_${name}_UNAVAILABLE`);
  if (source.identity?.chainId !== chainId || source.identity?.validator !== validator) {
    fail(`STARTUP_${name}_IDENTITY_MISMATCH`);
  }
  if (source.complete !== true) fail(`STARTUP_${name}_INCOMPLETE`);
  if (!Number.isSafeInteger(source.generation) || source.generation < 0 ||
      !HASH.test(source.digest ?? "") || !Array.isArray(source.records) ||
      source.records.length > 10_000 || !HASH.test(source.recordsDigest ?? "")) {
    fail(`STARTUP_${name}_MALFORMED`);
  }
  const normalized = [];
  const seen = new Set();
  for (const record of source.records) {
    if (!record || typeof record.tuple !== "string" || record.tuple.length < 1 || record.tuple.length > 512 ||
        typeof record.message !== "string" || record.message.length < 1 || record.message.length > 4096 ||
        !["intent", "signed"].includes(record.status) || seen.has(record.tuple) ||
        tupleFromMessage(record.message, chainId, validator) !== record.tuple ||
        (record.status === "signed" && !SIGNATURE.test(record.signature ?? "")) ||
        (record.status === "intent" && record.signature != null)) {
      fail(`STARTUP_${name}_RECORD_INVALID`);
    }
    if (name === "CHAIN_REPLAY" && record.status !== "signed") {
      fail("STARTUP_CHAIN_REPLAY_RECORD_NOT_SIGNED");
    }
    seen.add(record.tuple);
    normalized.push(Object.freeze({
      tuple: record.tuple,
      message: record.message,
      status: record.status,
      signature: record.status === "signed" ? record.signature : null,
    }));
  }
  if (recordsDigest(normalized) !== source.recordsDigest) fail(`STARTUP_${name}_RECORD_DIGEST_MISMATCH`);
  return Object.freeze({ ...source, records: Object.freeze(normalized) });
}

function assertRecordSubset(records, signerRecords, name) {
  const signerMap = new Map(signerRecords.map((record) => [record.tuple, record]));
  for (const record of records) {
    const signer = signerMap.get(record.tuple);
    if (!signer || signer.message !== record.message ||
        (record.status === "signed" &&
          (signer.status !== "signed" || signer.signature !== record.signature))) {
      fail(`STARTUP_${name}_SIGNER_HISTORY_CONFLICT`);
    }
  }
}

function tokenOf(source) {
  return Object.freeze({
    generation: source.generation,
    digest: source.digest,
    recordsDigest: source.recordsDigest,
  });
}

function sameToken(left, right) {
  return Boolean(left && right &&
    left.generation === right.generation &&
    left.digest === right.digest &&
    left.recordsDigest === right.recordsDigest);
}

/**
 * Production startup gate orchestration.
 *
 * The provider is a trusted adapter boundary: it must read complete, replay-verified
 * chain/node snapshots and verify a fresh CometBFT light-client update against an
 * independently pinned, versioned Witness trust anchor. Record inclusion and header
 * AppHash binding are verified locally; a local hash, HTTPS response, or unconditional
 * provider "true" is not a production proof.
 */
export async function reconcileSignerStartup({ provider, journal, genesis, chainId, validator, signerInstanceId, trustContext }) {
  if (!provider || typeof provider.readChainReplay !== "function" ||
      typeof provider.readNodeSafety !== "function" ||
      typeof provider.commitReconciliation !== "function" ||
      typeof provider.readWitnessProof !== "function" ||
      typeof provider.readCurrent !== "function" ||
      !journal || typeof journal.historySnapshot !== "function" ||
      !genesis || genesis.chainId !== chainId || !HASH.test(validator ?? "") ||
      typeof signerInstanceId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(signerInstanceId) ||
      !trustContext || trustContext.version !== 1 || trustContext.chainId !== chainId ||
      !trustContext.trustedLightBlock || !trustContext.options) {
    fail("STARTUP_RECONCILIATION_PROVIDER_INVALID");
  }

  const genesisHash = sha256(canonicalJson(genesis));
  const challenge = sha256(randomBytes(32));
  const [chainRaw, nodeRaw, signerHistory] = await Promise.all([
    provider.readChainReplay({ challenge, chainId, validator }),
    provider.readNodeSafety({ challenge, chainId, validator }),
    readCompleteSignerHistory(journal, chainId, validator, challenge),
  ]);
  const chain = validateSource(chainRaw, "CHAIN_REPLAY", chainId, validator);
  const node = validateSource(nodeRaw, "NODE_SAFETY", chainId, validator);

  if (chain.genesisHash !== genesisHash ||
      !Number.isSafeInteger(chain.tipHeight) || chain.tipHeight < 0 ||
      !HASH.test(chain.tipHash ?? "") ||
      !Number.isSafeInteger(node.height) || node.height < 1 ||
      !Number.isSafeInteger(node.committedHeight) || node.committedHeight < 0 ||
      node.committedHeight > chain.tipHeight ||
      (node.committedHeight === 0 && node.committedHash !== null) ||
      (node.committedHeight > 0 && (!HASH.test(node.committedHash ?? "") ||
        chain.hashAtCommittedHeight !== node.committedHash)) ||
      (node.committedHeight > 0 && node.committedHeight === chain.tipHeight &&
        chain.hashAtCommittedHeight !== chain.tipHash) ||
      node.height > chain.tipHeight + 1) {
    fail("STARTUP_CHAIN_NODE_TIP_CONFLICT");
  }

  assertRecordSubset(node.records, signerHistory.records, "NODE_SAFETY");
  assertRecordSubset(chain.records, signerHistory.records, "CHAIN_REPLAY");
  for (const record of node.records) {
    if (Number(record.tuple.split("|")[2]) !== node.height) {
      fail("STARTUP_NODE_SAFETY_RECORD_HEIGHT_MISMATCH");
    }
  }
  for (const record of chain.records) {
    if (Number(record.tuple.split("|")[2]) > chain.tipHeight) {
      fail("STARTUP_CHAIN_RECORD_ABOVE_TIP");
    }
  }

  const expectedBase = {
    version: 1,
    challenge,
    chainId,
    validator,
    genesisHash,
    chainGeneration: chain.generation,
    chainDigest: chain.digest,
    chainRecordsDigest: chain.recordsDigest,
    nodeSafetyGeneration: node.generation,
    nodeSafetyDigest: node.digest,
    nodeSafetyRecordsDigest: node.recordsDigest,
    signerDigest: signerHistory.digest,
    signerRecordsDigest: signerHistory.recordsDigest,
    signerGeneration: signerHistory.generation,
    signerRecordCount: signerHistory.recordCount,
    signerInstanceId,
    nodeSafetyHeight: node.height,
    chainTipHeight: chain.tipHeight,
    chainTipHash: chain.tipHash,
    committedHeight: node.committedHeight,
    committedHash: node.committedHash,
  };
  const reconciliationDigest = computeStartupReconciliationDigest(expectedBase);
  const expected = Object.freeze({ ...expectedBase, reconciliationDigest });

  // Explicitly submit the nonce-bound v3 commitment before asking for its proof.
  // The returned acknowledgement is not trusted as evidence; the proof and
  // independently anchored CometBFT light-client update below remain mandatory.
  try {
    await provider.commitReconciliation(expected);
  } catch {
    fail("STARTUP_WITNESS_COMMIT_FAILED");
  }

  let proof;
  try {
    proof = await provider.readWitnessProof(expected);
  } catch {
    fail("STARTUP_WITNESS_UNAVAILABLE");
  }
  const proofKeys = [
    "chainDigest", "chainGeneration", "chainRecordsDigest", "chainTipHash", "chainTipHeight",
    "chainId", "challenge", "committedHash", "committedHeight", "genesisHash",
    "nodeSafetyDigest", "nodeSafetyGeneration", "nodeSafetyRecordsDigest", "nodeSafetyHeight",
    "recordProof", "untrustedLightBlock", "signerDigest", "signerGeneration", "signerRecordCount",
    "signerRecordsDigest", "signerInstanceId", "validator", "version", "witnessAppHash", "reconciliationDigest",
    "witnessHeight", "witnessValidatorSetHash",
  ].sort().join("|");
  if (!proof || typeof proof !== "object" || Array.isArray(proof) ||
      Object.keys(proof).sort().join("|") !== proofKeys ||
      proof.version !== expected.version || proof.challenge !== challenge ||
      proof.chainId !== chainId || proof.validator !== validator ||
      proof.genesisHash !== genesisHash ||
      proof.chainGeneration !== chain.generation || proof.chainDigest !== chain.digest ||
      proof.chainRecordsDigest !== chain.recordsDigest ||
      proof.nodeSafetyGeneration !== node.generation || proof.nodeSafetyDigest !== node.digest ||
      proof.nodeSafetyRecordsDigest !== node.recordsDigest ||
      proof.nodeSafetyHeight !== node.height || proof.signerInstanceId !== signerInstanceId ||
      proof.signerDigest !== signerHistory.digest ||
      proof.signerRecordsDigest !== signerHistory.recordsDigest ||
      proof.reconciliationDigest !== reconciliationDigest ||
      proof.signerRecordCount !== signerHistory.recordCount ||
      proof.chainTipHeight !== chain.tipHeight || proof.chainTipHash !== chain.tipHash ||
      proof.committedHeight !== node.committedHeight || proof.committedHash !== node.committedHash ||
      proof.signerGeneration !== expected.signerGeneration ||
      !Number.isSafeInteger(proof.witnessHeight) || proof.witnessHeight < 1 ||
      !HASH.test(proof.witnessAppHash ?? "") ||
      !HASH.test(proof.witnessValidatorSetHash ?? "") ||
      !proof.recordProof || typeof proof.recordProof !== "object" || Array.isArray(proof.recordProof) ||
      !proof.untrustedLightBlock || typeof proof.untrustedLightBlock !== "object" || Array.isArray(proof.untrustedLightBlock)) {
    fail("STARTUP_WITNESS_PROOF_INVALID");
  }
  let recordProofResult;
  let headerProofResult;
  try {
    const record = proof.recordProof.record;
    if (!record || typeof record.ownership_epoch !== "string") {
      fail("STARTUP_WITNESS_RECORD_PROOF_INVALID");
    }
    recordProofResult = verifyWitnessRecordProof(proof.recordProof, {
      chainId,
      validatorPublicKey: validator,
      signerInstanceId,
      ownershipEpoch: record.ownership_epoch,
      journalGeneration: signerHistory.generation,
      journalDigest: signerHistory.digest,
      startupChallenge: challenge,
      reconciliationDigest,
    });
    headerProofResult = assertWitnessProofMatchesHeader(
      proof.recordProof,
      proof.untrustedLightBlock.signed_header?.header,
      chainId,
    );
  } catch {
    fail("STARTUP_WITNESS_RECORD_PROOF_INVALID");
  }
  if (recordProofResult.appHash !== proof.witnessAppHash ||
      headerProofResult.headerHeight !== String(proof.witnessHeight)) {
    fail("STARTUP_WITNESS_COMMITMENT_MISMATCH");
  }

  let current;
  try {
    current = await provider.readCurrent({ challenge, expected });
  } catch {
    fail("STARTUP_SOURCE_RECHECK_UNAVAILABLE");
  }
  if (!sameToken(tokenOf(chain), current?.chain) ||
      !sameToken(tokenOf(node), current?.nodeSafety)) {
    fail("STARTUP_SOURCE_CHANGED_DURING_RECONCILIATION");
  }

  const signerAfter = await readCompleteSignerHistory(journal, chainId, validator, challenge);
  if (signerAfter.digest !== signerHistory.digest ||
      signerAfter.recordCount !== signerHistory.recordCount ||
      signerAfter.recordsDigest !== signerHistory.recordsDigest) {
    fail("STARTUP_SIGNER_HISTORY_CHANGED");
  }

  // Final authorization is performed here, not by the untrusted proof adapter.
  // The trusted LightBlock and policy come only from the local protected trust file.
  let lightClientResult;
  try {
    lightClientResult = verifyWitnessCommitProof({
      recordProof: proof.recordProof,
      trustedLightBlock: trustContext.trustedLightBlock,
      untrustedLightBlock: proof.untrustedLightBlock,
      options: trustContext.options,
      now: new Date().toISOString(),
      expected: {
        chainId,
        validatorPublicKey: validator,
        signerInstanceId,
        ownershipEpoch: proof.recordProof.record.ownership_epoch,
        journalGeneration: signerHistory.generation,
        journalDigest: signerHistory.digest,
        startupChallenge: challenge,
        reconciliationDigest,
      },
    });
  } catch {
    fail("STARTUP_WITNESS_QUORUM_INVALID");
  }
  if (lightClientResult.appHash !== proof.witnessAppHash ||
      lightClientResult.headerHeight !== String(proof.witnessHeight)) {
    fail("STARTUP_WITNESS_COMMITMENT_MISMATCH");
  }

  return Object.freeze({
    status: "reconciled",
    signingAllowed: true,
    chainId,
    validator,
    signerInstanceId,
    genesisHash,
    challenge,
    chainTipHeight: chain.tipHeight,
    chainTipHash: chain.tipHash,
    nodeSafetyGeneration: node.generation,
    signerGeneration: proof.signerGeneration,
    signerDigest: signerHistory.digest,
    reconciliationDigest,
    witnessHeight: proof.witnessHeight,
    witnessValidatorSetHash: proof.witnessValidatorSetHash,
    signerRecordCount: signerHistory.recordCount,
  });
}
