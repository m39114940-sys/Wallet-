// Witness v2 transfer-ack quorum verifier (proposal contract; no transfer execution).
// Every supplied acknowledgement is verified. A valid but conflicting fourth
// statement is treated as equivocation, never silently discarded.
import { verifyWitnessV2TransferAcknowledgement } from "./witness-v2-transfer-ack.js";

const fail = (code) => { throw new Error(code); };
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const nonNegative = (n) => Number.isSafeInteger(n) && n >= 0;
const SHARED_FIELDS = [
  "protocol", "chainId", "validatorPublicKey", "signerInstanceId", "authoritySetVersion",
  "transferId", "ownershipRecordDigest", "previousOwnershipRecordDigest", "oldOwnerId",
  "newOwnerId", "oldOwnerEpoch", "newOwnerEpoch", "oldFenceEpoch", "newFenceEpoch",
  "keyProviderId", "keyProviderAttestationDigest", "providerSequence",
  "operationLogHighWatermark", "journalDigest",
];

function validateTrustSet(trustPolicy) {
  if (!trustPolicy || !positive(trustPolicy.version) || !Array.isArray(trustPolicy.keys) ||
      trustPolicy.keys.length !== 4) fail("WITNESS_V2_TRANSFER_ACK_QUORUM_TRUST_SET_INVALID");
  const authorityIds = new Set();
  const keyIds = new Set();
  const publicKeys = new Set();
  for (const key of trustPolicy.keys) {
    if (!key || typeof key.authorityId !== "string" || !key.authorityId ||
        typeof key.keyId !== "string" || !key.keyId ||
        typeof key.publicKeyHex !== "string" || !/^[0-9a-f]{64}$/.test(key.publicKeyHex) ||
        key.revoked === true || (key.revoked !== undefined && typeof key.revoked !== "boolean") ||
        authorityIds.has(key.authorityId) || keyIds.has(key.keyId) || publicKeys.has(key.publicKeyHex)) {
      fail("WITNESS_V2_TRANSFER_ACK_QUORUM_TRUST_SET_INVALID");
    }
    authorityIds.add(key.authorityId);
    keyIds.add(key.keyId);
    publicKeys.add(key.publicKeyHex);
  }
  return authorityIds;
}

/**
 * acknowledgements: [{ payloadBytes, signatureHex }]
 * checkpointsByAuthority: trusted durable local high-water marks keyed by authorityId.
 * expectedContext must come from independently trusted transfer/ownership/provider state.
 */
export function verifyWitnessV2TransferAcknowledgementQuorum(
  acknowledgements, trustPolicy, expectedContext, checkpointsByAuthority,
) {
  const trustedAuthorities = validateTrustSet(trustPolicy);
  if (!Array.isArray(acknowledgements) || acknowledgements.length < 3 || acknowledgements.length > 4) {
    fail("WITNESS_V2_TRANSFER_ACK_QUORUM_NOT_MET");
  }
  if (!expectedContext || typeof expectedContext !== "object" ||
      !nonNegative(expectedContext.minimumOperationLogHighWatermark) ||
      !checkpointsByAuthority || typeof checkpointsByAuthority !== "object" ||
      Array.isArray(checkpointsByAuthority)) {
    fail("WITNESS_V2_TRANSFER_ACK_QUORUM_CONTEXT_INVALID");
  }

  const seen = new Set();
  const verified = [];
  for (const item of acknowledgements) {
    if (!item || !Object.hasOwn(item, "payloadBytes") || typeof item.signatureHex !== "string") {
      fail("WITNESS_V2_TRANSFER_ACK_QUORUM_INPUT_INVALID");
    }
    // Parse only to select the authority-local checkpoint. The single-ack verifier
    // re-parses canonical bytes and verifies the complete signed statement.
    let untrustedPayload;
    try {
      const bytes = Buffer.isBuffer(item.payloadBytes) ? item.payloadBytes : Buffer.from(item.payloadBytes);
      untrustedPayload = JSON.parse(bytes.toString("utf8"));
    } catch {
      fail("WITNESS_V2_TRANSFER_ACK_QUORUM_INPUT_INVALID");
    }
    const authorityId = untrustedPayload?.authorityId;
    if (typeof authorityId !== "string" || !trustedAuthorities.has(authorityId)) {
      fail("WITNESS_V2_TRANSFER_ACK_AUTHORITY_NOT_TRUSTED");
    }
    if (seen.has(authorityId)) fail("WITNESS_V2_TRANSFER_ACK_DUPLICATE_AUTHORITY");
    seen.add(authorityId);
    const checkpoint = checkpointsByAuthority[authorityId];
    if (!checkpoint || !nonNegative(checkpoint.lastAuthorityControlSequence) ||
        !nonNegative(checkpoint.lastStatementSequence)) {
      fail("WITNESS_V2_TRANSFER_ACK_QUORUM_CHECKPOINT_REQUIRED");
    }
    const expected = {
      ...expectedContext,
      lastAuthorityControlSequence: checkpoint.lastAuthorityControlSequence,
      lastStatementSequence: checkpoint.lastStatementSequence,
    };
    const result = verifyWitnessV2TransferAcknowledgement(
      item.payloadBytes, item.signatureHex, trustPolicy, expected,
    );
    verified.push(result);
  }

  if (verified.length < 3) fail("WITNESS_V2_TRANSFER_ACK_QUORUM_NOT_MET");
  const reference = verified[0].payload;
  for (const result of verified.slice(1)) {
    for (const field of SHARED_FIELDS) {
      if (result.payload[field] !== reference[field]) {
        fail("WITNESS_V2_TRANSFER_ACK_EQUIVOCATION");
      }
    }
  }

  return Object.freeze({
    protocol: "SNN-WITNESS-TRANSFER-ACK-QUORUM-v2",
    threshold: 3,
    authoritySetSize: 4,
    transferId: reference.transferId,
    ownershipRecordDigest: reference.ownershipRecordDigest,
    journalDigest: reference.journalDigest,
    operationLogHighWatermark: reference.operationLogHighWatermark,
    authorities: Object.freeze([...seen].sort()),
    acknowledgements: Object.freeze(verified.map((item) => Object.freeze({
      authorityId: item.authorityId,
      acknowledgementDigest: item.acknowledgementDigest,
      authorityControlSequence: item.authorityControlSequence,
      statementSequence: item.statementSequence,
    }))),
  });
}
