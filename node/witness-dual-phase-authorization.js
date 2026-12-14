// Phase-level verifier for the mandatory fixed 3/4 AND network 3/4 Witness policy.
// This verifies receipts only; it does not collect receipts or activate signer runtime.
import { createHash } from "node:crypto";
import { verifyWitnessDualQuorum } from "./witness-dual-quorum.js";
import { canonicalizeWitnessReceiptPayload } from "./witness-authority-receipts.js";

const HASH = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function validateOperation(operation) {
  if (!operation || typeof operation !== "object" || Array.isArray(operation) ||
      !ID.test(operation.chainId ?? "") ||
      !HASH.test(operation.validatorPublicKey ?? "") ||
      !ID.test(operation.signerInstanceId ?? "") ||
      !HASH.test(operation.operationId ?? "") ||
      !HASH.test(operation.requestDigest ?? "") ||
      !Number.isSafeInteger(operation.fenceEpoch) || operation.fenceEpoch < 1 ||
      !["INTENT", "SIGNATURE_RESULT"].includes(operation.phase)) {
    fail("WITNESS_DUAL_PHASE_OPERATION_INVALID");
  }
}

function assertExpectedBinding(operation, expected) {
  if (!expected || expected.chainId !== operation.chainId ||
      expected.validatorPublicKey !== operation.validatorPublicKey ||
      expected.signerInstanceId !== operation.signerInstanceId ||
      expected.operationId !== operation.operationId ||
      expected.requestDigest !== operation.requestDigest ||
      expected.fenceEpoch !== operation.fenceEpoch ||
      expected.protocol !== "SNN-WITNESS-RECEIPT-v1" ||
      expected.operationType !== operation.phase ||
      expected.terminalStatus !== "COMMITTED" ||
      (operation.phase === "INTENT" && expected.resultDigest !== null) ||
      (operation.phase === "SIGNATURE_RESULT" && !HASH.test(expected.resultDigest ?? ""))) {
    fail("WITNESS_DUAL_PHASE_EXPECTATION_BINDING_INVALID");
  }
}

function digestReceipts(receipts) {
  const sorted = receipts.slice().sort((left, right) =>
    Buffer.compare(
      Buffer.from(left.payload.authorityId, "utf8"),
      Buffer.from(right.payload.authorityId, "utf8"),
    ),
  );
  const hash = createHash("sha256");
  hash.update("SNN-WITNESS-DUAL-PHASE-RECEIPTS-v1\n", "utf8");
  for (const receipt of sorted) {
    hash.update(canonicalizeWitnessReceiptPayload(receipt.payload));
    hash.update(Buffer.from(receipt.signature, "hex"));
  }
  return hash.digest("hex");
}

export function verifyWitnessDualPhaseAuthorization({
  operation,
  expectedReceipt,
  fixedAuthoritySet,
  networkAuthoritySet,
  fixedReceipts,
  networkReceipts,
}) {
  validateOperation(operation);
  assertExpectedBinding(operation, expectedReceipt);

  // Both groups are checked against the exact same operation/phase expectation.
  // verifyWitnessDualQuorum enforces independent 3-of-4 thresholds and rejects
  // all cross-group identity/key/public-key overlap. No pooled threshold exists.
  const quorum = verifyWitnessDualQuorum({
    fixedAuthoritySet,
    networkAuthoritySet,
    fixedReceipts,
    networkReceipts,
    expected: expectedReceipt,
  });
  const fixedReceiptsDigest = digestReceipts(fixedReceipts);
  const networkReceiptsDigest = digestReceipts(networkReceipts);
  const receiptBinding = createHash("sha256").update(JSON.stringify([
    "SNN-WITNESS-DUAL-PHASE-CERTIFICATE-v1",
    operation.chainId,
    operation.validatorPublicKey,
    operation.signerInstanceId,
    operation.operationId,
    operation.requestDigest,
    operation.fenceEpoch,
    operation.phase,
    expectedReceipt.resultDigest,
    expectedReceipt.resultCode,
    quorum.fixedAuthoritySetVersion,
    quorum.networkAuthoritySetVersion,
    fixedReceiptsDigest,
    networkReceiptsDigest,
  ]), "utf8").digest("hex");
  return Object.freeze({
    protocol: "SNN-WITNESS-DUAL-PHASE-4-3-4-3-v1",
    phase: operation.phase,
    operationId: operation.operationId,
    requestDigest: operation.requestDigest,
    fenceEpoch: operation.fenceEpoch,
    fixedAuthoritySetVersion: quorum.fixedAuthoritySetVersion,
    networkAuthoritySetVersion: quorum.networkAuthoritySetVersion,
    fixedAuthorityIds: quorum.fixedAuthorityIds,
    networkAuthorityIds: quorum.networkAuthorityIds,
    fixedThreshold: 3,
    networkThreshold: 3,
    totalMatchingReceipts: quorum.totalMatchingReceipts,
    fixedReceiptsDigest,
    networkReceiptsDigest,
    receiptBinding,
  });
}
