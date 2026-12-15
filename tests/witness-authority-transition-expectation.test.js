import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { canonicalizeWitnessReceiptPayload } from "../node/witness-authority-receipts.js";
import { createWitnessAuthorityPreflight } from "../node/witness-authority-preflight.js";
import {
  deriveWitnessIntentReceiptExpectation,
  deriveWitnessResultReceiptExpectation,
} from "../node/witness-authority-transition-expectation.js";

const operation = {
  chainId: "snn-testnet",
  validatorPublicKey: "a".repeat(64),
  signerInstanceId: "signer-01",
  operationId: "b".repeat(64),
  requestDigest: "a5b53de170d5f7f1563043938de21f00f2ca177d3204fa774d79322e515dc15e",
  operationType: "prevote",
  consensusHeight: 12,
  consensusRound: 0,
  messageDigest: "d".repeat(64),
  fenceEpoch: 3,
};

const keyPairs = Array.from({ length: 4 }, () => generateKeyPairSync("ed25519"));
const authoritySet = {
  version: 2,
  communityAuthorityId: "authority-1",
  authorities: keyPairs.map((pair, index) => ({
    authorityId: `authority-${index + 1}`,
    keyId: `key-${index + 1}`,
    publicKey: pair.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex"),
    revoked: false,
  })),
};

function checkpointStore() {
  return {
    version: 1, authoritySetVersion: authoritySet.version,
    communityAuthorityId: authoritySet.communityAuthorityId,
    authorities: authoritySet.authorities.map((a) => ({
      authorityId: a.authorityId, authorityKeyId: a.keyId, authorityPublicKey: a.publicKey,
      authoritySetVersion: authoritySet.version, communityAuthorityId: authoritySet.communityAuthorityId,
      statementSequence: 0, statementDigest: null,
    })),
  };
}

async function trustedPreflight() {
  const request = {
    chainId: operation.chainId,
    validatorPublicKey: operation.validatorPublicKey,
    signerInstanceId: operation.signerInstanceId,
    consensusHeight: operation.consensusHeight,
    consensusRound: operation.consensusRound,
    consensusOperationType: operation.operationType,
    operationId: operation.operationId,
    requestDigest: operation.requestDigest,
  };
  let highWater = checkpointStore();
  const clients = Object.fromEntries(authoritySet.authorities.map((authority, index) => [
    authority.authorityId,
    {
      async state(challengeRequest) {
        const payload = {
          protocol: "SNN-WITNESS-AUTHORITY-STATE-v1",
          authoritySetVersion: authoritySet.version,
          authorityId: authority.authorityId,
          authorityKeyId: authority.keyId,
          ...challengeRequest,
          generation: 7,
          journalDigest: "e".repeat(64),
          fenceEpoch: operation.fenceEpoch,
          signerStatus: "ACTIVE",
          operationPhase: "RESERVED",
          resultDigest: null,
          statementSequence: 1,
          auditCheckpoint: `audit-${index + 1}`,
          resultCode: "STATE_OK",
        };
        const bytes = Buffer.concat([
          Buffer.from("SNN-WITNESS-AUTHORITY-STATE-v1\n"),
          canonicalizeWitnessReceiptPayload(payload),
        ]);
        return {
          payload,
          signature: sign(null, bytes, keyPairs[index].privateKey).toString("hex"),
        };
      },
    },
  ]));
  const coordinator = createWitnessAuthorityPreflight({
    authoritySet,
    clients,
    loadHighestAcceptedSequences: async () => structuredClone(highWater),
    persistHighestAcceptedSequences: async ({ expected, next }) => {
      assert.deepEqual(expected, highWater);
      highWater = structuredClone(next);
      return true;
    },
  });
  return (await coordinator.preflight(request)).quorum;
}

test("derives intent expectation only from cryptographically verified preflight quorum", async () => {
  const preflight = await trustedPreflight();
  const expected = deriveWitnessIntentReceiptExpectation({ operation, preflight });
  assert.equal(expected.operationType, "INTENT");
  assert.equal(expected.previousGeneration, 7);
  assert.equal(expected.resultingGeneration, 8);
  assert.equal(expected.previousJournalDigest, "e".repeat(64));
  assert.equal(expected.resultingJournalDigest,
    "2866f1caf3ce5935cd0475b727d02b57c4d1d57cbe950d6fc6d198bd71657703");
  assert.equal(expected.resultDigest, null);
  assert.equal(expected.terminalStatus, "COMMITTED");
});

test("derives result expectation from exact intent checkpoint and signature bytes", async () => {
  const preflight = await trustedPreflight();
  const intentExpectation = deriveWitnessIntentReceiptExpectation({ operation, preflight });
  const expected = deriveWitnessResultReceiptExpectation({
    operation, intentExpectation, signature: "f".repeat(128),
  });
  assert.equal(expected.operationType, "SIGNATURE_RESULT");
  assert.equal(expected.previousGeneration, 8);
  assert.equal(expected.resultingGeneration, 9);
  assert.equal(expected.previousJournalDigest, intentExpectation.resultingJournalDigest);
  assert.equal(expected.resultDigest.length, 64);
  assert.equal(expected.terminalStatus, "COMMITTED");
});

test("rejects caller-forged preflight projections even when all visible fields match", () => {
  const forged = {
    authoritySetVersion: 2,
    generation: 7,
    journalDigest: "e".repeat(64),
    fenceEpoch: 3,
    signerStatus: "ACTIVE",
    operationPhase: "RESERVED",
    threshold: 3,
    matchingStatements: 3,
    authorityIds: ["authority-1", "authority-2", "authority-3"],
    statements: ["authority-1", "authority-2", "authority-3"].map((authorityId) => ({
      payload: {
        authoritySetVersion: 2, authorityId,
        chainId: operation.chainId,
        validatorPublicKey: operation.validatorPublicKey,
        signerInstanceId: operation.signerInstanceId,
        operationId: operation.operationId,
        requestDigest: operation.requestDigest,
        consensusHeight: operation.consensusHeight,
        consensusRound: operation.consensusRound,
        consensusOperationType: operation.operationType,
        generation: 7, journalDigest: "e".repeat(64), fenceEpoch: 3,
        signerStatus: "ACTIVE", operationPhase: "RESERVED", resultDigest: null,
      },
    })),
  };
  assert.throws(() => deriveWitnessIntentReceiptExpectation({
    operation, preflight: forged,
  }), (error) => error.code === "WITNESS_TRANSITION_PREFLIGHT_UNVERIFIED");
});

test("rejects copied preflight projections because copying drops verified provenance", async () => {
  const verified = await trustedPreflight();
  assert.throws(() => deriveWitnessIntentReceiptExpectation({
    operation, preflight: { ...verified },
  }), (error) => error.code === "WITNESS_TRANSITION_PREFLIGHT_UNVERIFIED");
});

test("rejects result expectation when operation or signature differs", async () => {
  const preflight = await trustedPreflight();
  const intentExpectation = deriveWitnessIntentReceiptExpectation({ operation, preflight });
  assert.throws(() => deriveWitnessResultReceiptExpectation({
    operation: { ...operation, operationId: "9".repeat(64) },
    intentExpectation,
    signature: "f".repeat(128),
  }), (error) => error.code === "WITNESS_TRANSITION_REQUEST_DIGEST_INVALID");
  assert.throws(() => deriveWitnessResultReceiptExpectation({
    operation, intentExpectation, signature: "not-hex",
  }), (error) => error.code === "WITNESS_TRANSITION_INTENT_EXPECTATION_INVALID");
});
