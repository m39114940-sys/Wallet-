import { createHash, randomBytes } from "node:crypto";
import { proposalMessage, voteMessage, NIL } from "../chain/core.js";
import { canonicalJson, verifyText } from "../chain/crypto.js";

const HASH = /^[a-f0-9]{64}$/;
const SIGNATURE = /^[a-f0-9]{128}$/;
const OPERATIONS = new Set(["proposal", "prevote", "precommit"]);
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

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
    generation: null,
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
 * chain/node snapshots and cryptographically verify a fresh Witness quorum proof against
 * an independently pinned, versioned Witness validator set. A local hash, HTTPS response,
 * or provider's unconditional "true" is not a production proof.
 */
export async function reconcileSignerStartup({ provider, journal, genesis, chainId, validator }) {
  if (!provider || typeof provider.readChainReplay !== "function" ||
      typeof provider.readNodeSafety !== "function" ||
      typeof provider.readWitnessProof !== "function" ||
      typeof provider.verifyWitnessProof !== "function" ||
      typeof provider.readSignerAntiRollbackWitness !== "function" ||
      typeof provider.readCurrent !== "function" ||
      !journal || typeof journal.historySnapshot !== "function" ||
      !genesis || genesis.chainId !== chainId || !HASH.test(validator ?? "")) {
    fail("STARTUP_RECONCILIATION_PROVIDER_INVALID");
  }
  // This gate only authorizes an already-enrolled signer. First enrollment must
  // use a separate, explicit Witness ceremony; an absent local journal can equally
  // mean deletion or rollback and must never be silently treated as first use.
  if (journal.journalWasMissingAtStartup === true) {
    fail("STARTUP_SIGNER_JOURNAL_MISSING_AFTER_ENROLLMENT");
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
      node.committedHeight > node.height ||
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

  const expected = Object.freeze({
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
    signerRecordCount: signerHistory.recordCount,
    chainTipHeight: chain.tipHeight,
    chainTipHash: chain.tipHash,
    committedHeight: node.committedHeight,
    committedHash: node.committedHash,
  });

  // The quorum verifier must not choose its own trust root from the proof.
  // Obtain the validator-set pin independently from the provider's out-of-band
  // trust configuration, then bind the proof to that exact static set.
  let trustedWitnessSet;
  try {
    if (typeof provider.readTrustedWitnessValidatorSet !== "function") {
      fail("STARTUP_WITNESS_TRUST_ROOT_UNAVAILABLE");
    }
    trustedWitnessSet = await provider.readTrustedWitnessValidatorSet({
      chainId,
      validator,
      genesisHash,
    });
  } catch (error) {
    if (error?.code?.startsWith("STARTUP_")) throw error;
    fail("STARTUP_WITNESS_TRUST_ROOT_UNAVAILABLE");
  }
  if (!trustedWitnessSet || typeof trustedWitnessSet !== "object" ||
      Array.isArray(trustedWitnessSet) ||
      Object.keys(trustedWitnessSet).sort().join("|") !==
        "chainId|source|validFromHeight|validatorSetHash|version" ||
      trustedWitnessSet.version !== 1 ||
      trustedWitnessSet.chainId !== chainId ||
      trustedWitnessSet.source !== "out-of-band-pinned" ||
      !Number.isSafeInteger(trustedWitnessSet.validFromHeight) ||
      trustedWitnessSet.validFromHeight < 1 ||
      !HASH.test(trustedWitnessSet.validatorSetHash ?? "")) {
    fail("STARTUP_WITNESS_TRUST_ROOT_INVALID");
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
    "nodeSafetyDigest", "nodeSafetyGeneration", "nodeSafetyRecordsDigest",
    "quorumCertificate", "signerDigest", "signerGeneration", "signerRecordCount",
    "signerRecordsDigest", "validator", "version", "witnessAppHash",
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
      proof.signerDigest !== signerHistory.digest ||
      proof.signerRecordsDigest !== signerHistory.recordsDigest ||
      proof.signerRecordCount !== signerHistory.recordCount ||
      proof.chainTipHeight !== chain.tipHeight || proof.chainTipHash !== chain.tipHash ||
      proof.committedHeight !== node.committedHeight || proof.committedHash !== node.committedHash ||
      !Number.isSafeInteger(proof.signerGeneration) || proof.signerGeneration < 0 ||
      !Number.isSafeInteger(proof.witnessHeight) || proof.witnessHeight < 1 ||
      !HASH.test(proof.witnessAppHash ?? "") ||
      !HASH.test(proof.witnessValidatorSetHash ?? "") ||
      proof.witnessValidatorSetHash !== trustedWitnessSet.validatorSetHash ||
      proof.witnessHeight < trustedWitnessSet.validFromHeight ||
      !proof.quorumCertificate || typeof proof.quorumCertificate !== "object" ||
      Array.isArray(proof.quorumCertificate)) {
    fail("STARTUP_WITNESS_PROOF_INVALID");
  }
  // A quorum proof alone does not establish freshness against a restored signer disk.
  // Read the independently administered anti-rollback witness and bind its current
  // generation/digest to the same signer history carried by the quorum proof.
  let antiRollbackState;
  try {
    antiRollbackState = await provider.readSignerAntiRollbackWitness({
      chainId,
      validator,
      signerDigest: signerHistory.digest,
    });
  } catch {
    fail("STARTUP_SIGNER_ANTI_ROLLBACK_WITNESS_UNAVAILABLE");
  }
  const antiRollbackKeys =
    "chainId|generation|journalDigest|lastCommittedSequence|signerInstanceId|status|validatorPublicKey";
  if (!antiRollbackState || typeof antiRollbackState !== "object" ||
      Array.isArray(antiRollbackState) ||
      Object.keys(antiRollbackState).sort().join("|") !== antiRollbackKeys ||
      antiRollbackState.chainId !== chainId ||
      antiRollbackState.validatorPublicKey !== validator ||
      typeof antiRollbackState.signerInstanceId !== "string" ||
      !/^[A-Za-z0-9._:-]{1,128}$/.test(antiRollbackState.signerInstanceId) ||
      antiRollbackState.status !== "enrolled" ||
      !Number.isSafeInteger(antiRollbackState.generation) ||
      antiRollbackState.generation < 0 ||
      antiRollbackState.lastCommittedSequence !== antiRollbackState.generation + 1 ||
      !HASH.test(antiRollbackState.journalDigest ?? "") ||
      antiRollbackState.generation !== proof.signerGeneration ||
      antiRollbackState.journalDigest !== signerHistory.digest) {
    fail("STARTUP_SIGNER_ANTI_ROLLBACK_WITNESS_MISMATCH");
  }

  let verified = false;
  try {
    // Both trust inputs are independent of the proof: the validator-set pin
    // authenticates the quorum; the rollback witness authenticates freshness.
    verified = await provider.verifyWitnessProof(
      proof, expected, trustedWitnessSet, antiRollbackState,
    );
  } catch {
    verified = false;
  }
  if (verified !== true) fail("STARTUP_WITNESS_QUORUM_INVALID");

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

  // Re-read the out-of-band trust pin at the end of reconciliation. A trust
  // configuration rotation during proof verification must not authorize
  // startup against a validator set that is no longer the active pin.
  let trustedWitnessSetAfter;
  try {
    trustedWitnessSetAfter = await provider.readTrustedWitnessValidatorSet({
      chainId,
      validator,
      genesisHash,
    });
  } catch {
    fail("STARTUP_WITNESS_TRUST_ROOT_RECHECK_UNAVAILABLE");
  }
  if (!trustedWitnessSetAfter || typeof trustedWitnessSetAfter !== "object" ||
      Array.isArray(trustedWitnessSetAfter) ||
      Object.keys(trustedWitnessSetAfter).sort().join("|") !==
        "chainId|source|validFromHeight|validatorSetHash|version" ||
      trustedWitnessSetAfter.version !== trustedWitnessSet.version ||
      trustedWitnessSetAfter.chainId !== trustedWitnessSet.chainId ||
      trustedWitnessSetAfter.source !== trustedWitnessSet.source ||
      trustedWitnessSetAfter.validFromHeight !== trustedWitnessSet.validFromHeight ||
      trustedWitnessSetAfter.validatorSetHash !== trustedWitnessSet.validatorSetHash) {
    fail("STARTUP_WITNESS_TRUST_ROOT_CHANGED");
  }

  // Re-read the independent rollback anchor as the final gate. If another signer
  // instance advanced/revoked it during reconciliation, this startup must stop.
  let antiRollbackStateAfter;
  try {
    antiRollbackStateAfter = await provider.readSignerAntiRollbackWitness({
      chainId,
      validator,
      signerDigest: signerHistory.digest,
    });
  } catch {
    fail("STARTUP_SIGNER_ANTI_ROLLBACK_WITNESS_RECHECK_UNAVAILABLE");
  }
  if (!antiRollbackStateAfter || typeof antiRollbackStateAfter !== "object" ||
      Array.isArray(antiRollbackStateAfter) ||
      Object.keys(antiRollbackStateAfter).sort().join("|") !== antiRollbackKeys ||
      antiRollbackStateAfter.chainId !== antiRollbackState.chainId ||
      antiRollbackStateAfter.validatorPublicKey !== antiRollbackState.validatorPublicKey ||
      antiRollbackStateAfter.signerInstanceId !== antiRollbackState.signerInstanceId ||
      antiRollbackStateAfter.status !== antiRollbackState.status ||
      antiRollbackStateAfter.generation !== antiRollbackState.generation ||
      antiRollbackStateAfter.journalDigest !== antiRollbackState.journalDigest ||
      antiRollbackStateAfter.lastCommittedSequence !== antiRollbackState.lastCommittedSequence) {
    fail("STARTUP_SIGNER_ANTI_ROLLBACK_WITNESS_CHANGED");
  }

  return Object.freeze({
    status: "reconciled",
    signingAllowed: true,
    chainId,
    validator,
    genesisHash,
    challenge,
    chainTipHeight: chain.tipHeight,
    chainTipHash: chain.tipHash,
    nodeSafetyGeneration: node.generation,
    signerGeneration: proof.signerGeneration,
    signerDigest: signerHistory.digest,
    witnessHeight: proof.witnessHeight,
    witnessValidatorSetHash: proof.witnessValidatorSetHash,
    signerRecordCount: signerHistory.recordCount,
  });
}
