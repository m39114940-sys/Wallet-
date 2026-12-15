import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { canonicalizeWitnessReceiptPayload } from "../node/witness-authority-receipts.js";
import { createWitnessAuthorityPreflight } from "../node/witness-authority-preflight.js";
import { createWitnessV2IntentAuthorization } from "../node/witness-v2-intent-authorization.js";

const pairs = Array.from({ length: 4 }, () => generateKeyPairSync("ed25519"));
const authoritySet = {
  version: 2,
  communityAuthorityId: "authority-1",
  authorities: pairs.map((pair, index) => ({
    authorityId: `authority-${index + 1}`,
    keyId: `key-${index + 1}`,
    publicKey: pair.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex"),
    revoked: false,
  })),
};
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

function checkpointStore() {
  return {
    version: 1,
    authoritySetVersion: authoritySet.version,
    communityAuthorityId: authoritySet.communityAuthorityId,
    authorities: authoritySet.authorities.map((a) => ({
      authorityId: a.authorityId, authorityKeyId: a.keyId, authorityPublicKey: a.publicKey,
      authoritySetVersion: authoritySet.version, communityAuthorityId: authoritySet.communityAuthorityId,
      statementSequence: 0, statementDigest: null,
    })),
  };
}

function signed(payload, index, domain) {
  const signature = sign(null, Buffer.concat([
    Buffer.from(domain, "utf8"),
    canonicalizeWitnessReceiptPayload(payload),
  ]), pairs[index].privateKey).toString("hex");
  return { payload, signature };
}

function makeGate({ tamperReceipt = false } = {}) {
  const preflight = createWitnessAuthorityPreflight({
    authoritySet,
    clients: Object.fromEntries(authoritySet.authorities.map((authority, index) => [
      authority.authorityId,
      {
        async state(request) {
          return signed({
            protocol: "SNN-WITNESS-AUTHORITY-STATE-v1",
            authoritySetVersion: authoritySet.version,
            authorityId: authority.authorityId,
            authorityKeyId: authority.keyId,
            challenge: request.challenge,
            chainId: operation.chainId,
            validatorPublicKey: operation.validatorPublicKey,
            signerInstanceId: operation.signerInstanceId,
            consensusHeight: operation.consensusHeight,
            consensusRound: operation.consensusRound,
            consensusOperationType: operation.operationType,
            operationId: operation.operationId,
            requestDigest: operation.requestDigest,
            generation: 4,
            journalDigest: "e".repeat(64),
            fenceEpoch: operation.fenceEpoch,
            signerStatus: "ACTIVE",
            operationPhase: "RESERVED",
            resultDigest: null,
            statementSequence: 1,
            auditCheckpoint: `audit-${index + 1}`,
            resultCode: "STATE_OK",
          }, index, "SNN-WITNESS-AUTHORITY-STATE-v1\n");
        },
      },
    ])),
    loadHighestAcceptedSequences: async () => checkpointStore(),
    persistHighestAcceptedSequences: async () => true,
  });
  const coordinator = {
    async commitIntent({ expectedReceipt }) {
      const receipts = [0, 1, 2].map((index) => signed({
        ...expectedReceipt,
        authorityId: authoritySet.authorities[index].authorityId,
        authorityKeyId: authoritySet.authorities[index].keyId,
        auditCheckpoint: `sha256:${String(index + 1).repeat(64)}`,
      }, index, "SNN-WITNESS-RECEIPT-v1\n"));
      if (tamperReceipt) receipts[0].signature = "0".repeat(128);
      return {
        authoritySetVersion: authoritySet.version,
        authorityIds: ["authority-1", "authority-2", "authority-3"],
        matchingReceipts: 3,
        threshold: 3,
        operationId: operation.operationId,
        operationType: "INTENT",
        receipts,
      };
    },
  };
  const gate = createWitnessV2IntentAuthorization({
    authoritySet,
    authorities: authoritySet.authorities.map((authority) => ({
      authorityId: authority.authorityId,
      async reserve() { return { ...operation, phase: "RESERVED" }; },
    })),
    preflight,
    quorumCoordinator: coordinator,
    async loadOperationCheckpoint() { return null; },
    async persistOperationCheckpoint() { return true; },
  });
  return gate;
}

test("intent gate independently verifies all signed coordinator receipts", async () => {
  const gate = makeGate();
  const certificate = await gate.authorizeIntent({ operation });
  assert.equal(certificate.matchingReceipts, 3);
});

test("intent gate rejects a coordinator certificate with a forged authority signature", async () => {
  const gate = makeGate({ tamperReceipt: true });
  await assert.rejects(
    gate.authorizeIntent({ operation }),
    /WITNESS_RECEIPT_SIGNATURE_INVALID/,
  );
});
