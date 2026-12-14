import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { canonicalizeWitnessReceiptPayload } from "../node/witness-authority-receipts.js";
import { verifyWitnessDualPhaseAuthorization } from "../node/witness-dual-phase-authorization.js";

const fixedPairs = Array.from({ length: 4 }, () => generateKeyPairSync("ed25519"));
const networkPairs = Array.from({ length: 4 }, () => generateKeyPairSync("ed25519"));

function makeSet(prefix, pairs, version) {
  return {
    version,
    authorities: pairs.map((pair, index) => ({
      authorityId: `${prefix}-${index + 1}`,
      keyId: `${prefix}-key-${index + 1}`,
      publicKey: pair.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex"),
      revoked: false,
    })),
  };
}
const fixedAuthoritySet = makeSet("fixed", fixedPairs, 7);
const networkAuthoritySet = makeSet("network", networkPairs, 23);

function fixture(phase = "INTENT") {
  const operation = {
    chainId: "snn-testnet",
    validatorPublicKey: "b".repeat(64),
    signerInstanceId: "signer-01",
    operationId: "c".repeat(64),
    requestDigest: "d".repeat(64),
    fenceEpoch: 2,
    phase,
  };
  const expectedReceipt = {
    protocol: "SNN-WITNESS-RECEIPT-v1",
    chainId: operation.chainId,
    validatorPublicKey: operation.validatorPublicKey,
    signerInstanceId: operation.signerInstanceId,
    operationType: phase,
    operationId: operation.operationId,
    requestDigest: operation.requestDigest,
    previousGeneration: 4,
    resultingGeneration: 5,
    previousJournalDigest: "e".repeat(64),
    resultingJournalDigest: "f".repeat(64),
    fenceEpoch: operation.fenceEpoch,
    terminalStatus: "COMMITTED",
    resultCode: phase === "INTENT" ? "INTENT_ACCEPTED" : "RESULT_ACCEPTED",
    resultDigest: phase === "INTENT" ? null : "9".repeat(64),
    auditCheckpoint: "sha256:" + "1".repeat(64),
  };
  function receipts(set, pairs) {
    return [0, 1, 2].map((index) => {
      const authority = set.authorities[index];
      const payload = {
        ...expectedReceipt,
        authoritySetVersion: set.version,
        authorityId: authority.authorityId,
        authorityKeyId: authority.keyId,
      };
      const message = Buffer.concat([
        Buffer.from("SNN-WITNESS-RECEIPT-v1\n", "utf8"),
        canonicalizeWitnessReceiptPayload(payload),
      ]);
      return {
        payload,
        signature: sign(null, message, pairs[index].privateKey).toString("hex"),
      };
    });
  }
  return {
    operation,
    expectedReceipt,
    fixedReceipts: receipts(fixedAuthoritySet, fixedPairs),
    networkReceipts: receipts(networkAuthoritySet, networkPairs),
  };
}

test("requires fixed 3/4 and network 3/4 for INTENT", () => {
  const input = fixture("INTENT");
  const certificate = verifyWitnessDualPhaseAuthorization({
    ...input, fixedAuthoritySet, networkAuthoritySet,
  });
  assert.equal(certificate.phase, "INTENT");
  assert.equal(certificate.fixedThreshold, 3);
  assert.equal(certificate.networkThreshold, 3);
  assert.equal(certificate.totalMatchingReceipts, 6);
  assert.equal(certificate.fixedAuthorityIds.length, 3);
  assert.equal(certificate.networkAuthorityIds.length, 3);
});

test("requires fixed 3/4 and network 3/4 for SIGNATURE_RESULT", () => {
  const input = fixture("SIGNATURE_RESULT");
  const certificate = verifyWitnessDualPhaseAuthorization({
    ...input, fixedAuthoritySet, networkAuthoritySet,
  });
  assert.equal(certificate.phase, "SIGNATURE_RESULT");
  assert.equal(certificate.totalMatchingReceipts, 6);
});

test("rejects pooled 6-of-8 when either group is below 3", () => {
  const input = fixture("INTENT");
  assert.throws(() => verifyWitnessDualPhaseAuthorization({
    ...input,
    fixedAuthoritySet,
    networkAuthoritySet,
    fixedReceipts: [0, 1, 2, 3].map((index) => {
      const authority = fixedAuthoritySet.authorities[index];
      const payload = { ...input.fixedReceipts[0].payload, authorityId: authority.authorityId, authorityKeyId: authority.keyId };
      const message = Buffer.concat([Buffer.from("SNN-WITNESS-RECEIPT-v1\n"), canonicalizeWitnessReceiptPayload(payload)]);
      return { payload, signature: sign(null, message, fixedPairs[index].privateKey).toString("hex") };
    }),
    networkReceipts: input.networkReceipts.slice(0, 2),
  }), /WITNESS_QUORUM_NOT_REACHED/);
});

test("rejects a result quorum bound to a different operation or fence epoch", () => {
  const input = fixture("SIGNATURE_RESULT");
  assert.throws(() => verifyWitnessDualPhaseAuthorization({
    ...input,
    operation: { ...input.operation, fenceEpoch: 3 },
    fixedAuthoritySet,
    networkAuthoritySet,
  }), /WITNESS_DUAL_PHASE_EXPECTATION_BINDING_INVALID|WITNESS_RECEIPT_OPERATION_BINDING_MISMATCH/);
});

test("rejects any cross-group key or authority overlap", () => {
  const input = fixture("INTENT");
  const overlapping = {
    ...networkAuthoritySet,
    authorities: networkAuthoritySet.authorities.map((entry, index) =>
      index === 0 ? { ...entry, keyId: fixedAuthoritySet.authorities[0].keyId } : entry),
  };
  assert.throws(() => verifyWitnessDualPhaseAuthorization({
    ...input, fixedAuthoritySet, networkAuthoritySet: overlapping,
  }), /WITNESS_DUAL_QUORUM_GROUP_OVERLAP/);
});

test("rejects a SIGNATURE_RESULT expectation without a signature digest", () => {
  const input = fixture("SIGNATURE_RESULT");
  assert.throws(() => verifyWitnessDualPhaseAuthorization({
    ...input,
    expectedReceipt: { ...input.expectedReceipt, resultDigest: null },
    fixedAuthoritySet,
    networkAuthoritySet,
  }), /WITNESS_DUAL_PHASE_EXPECTATION_BINDING_INVALID/);
});

test("rejects an INTENT expectation that already contains a result digest", () => {
  const input = fixture("INTENT");
  assert.throws(() => verifyWitnessDualPhaseAuthorization({
    ...input,
    expectedReceipt: { ...input.expectedReceipt, resultDigest: "9".repeat(64) },
    fixedAuthoritySet,
    networkAuthoritySet,
  }), /WITNESS_DUAL_PHASE_EXPECTATION_BINDING_INVALID/);
});

test("dual-phase certificate binds exact signed receipt sets independent of arrival order", () => {
  const input = fixture("SIGNATURE_RESULT");
  const first = verifyWitnessDualPhaseAuthorization({
    ...input, fixedAuthoritySet, networkAuthoritySet,
  });
  const reordered = verifyWitnessDualPhaseAuthorization({
    ...input,
    fixedAuthoritySet,
    networkAuthoritySet,
    fixedReceipts: input.fixedReceipts.slice().reverse(),
    networkReceipts: input.networkReceipts.slice().reverse(),
  });
  assert.match(first.fixedReceiptsDigest, /^[0-9a-f]{64}$/);
  assert.match(first.networkReceiptsDigest, /^[0-9a-f]{64}$/);
  assert.equal(reordered.receiptBinding, first.receiptBinding);
});
