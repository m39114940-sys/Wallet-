// Consensus-verifiable operator-key enrollment for V3 validator registries.
// This proves control of both the validator key and a separate operator key. The
// identityCommitment is an opaque, self-asserted claim hash: it is NOT a legal-identity
// attestation and must never be used alone to claim Sybil resistance or independent status.
import { canonicalJson, sha256Hex, verifyText } from "./crypto.js";

export const VALIDATOR_REGISTRATION_V3_DOMAIN = "SNN-VALIDATOR-OPERATOR-REGISTRATION-V3";
export const ZERO_REGISTRATION_COMMITMENT_V3 = "0".repeat(64);
const HEX_64 = /^[0-9a-f]{64}$/;
const HEX_128 = /^[0-9a-f]{128}$/;

function fail(code, message = code) {
  throw Object.assign(new Error(message), { code });
}

export function operatorCommitmentV3(operatorPublicKey) {
  if (typeof operatorPublicKey !== "string" || !HEX_64.test(operatorPublicKey)) {
    fail("BAD_VALIDATOR_OPERATOR_KEY", "مفتاح المشغل غير صالح.");
  }
  return sha256Hex(`SNN-OPERATOR-KEY-V3|${operatorPublicKey}`);
}

export function operatorGroupCommitmentV3(operatorPublicKey) {
  if (typeof operatorPublicKey !== "string" || !HEX_64.test(operatorPublicKey)) {
    fail("BAD_VALIDATOR_OPERATOR_KEY", "مفتاح المشغل غير صالح.");
  }
  return sha256Hex(`SNN-OPERATOR-GROUP-V3|${operatorPublicKey}`);
}

export function normalizeValidatorRegistrationV3(tx) {
  const keys = ["type", "chainId", "validator", "operatorPublicKey", "identityCommitment", "signatureValidator", "signatureOperator"];
  if (!tx || typeof tx !== "object" || Array.isArray(tx) ||
      Object.keys(tx).sort().join("|") !== keys.slice().sort().join("|") ||
      tx.type !== "validator-register" || typeof tx.chainId !== "string" || tx.chainId.length < 1 || tx.chainId.length > 128 ||
      !HEX_64.test(tx.validator ?? "") || !HEX_64.test(tx.operatorPublicKey ?? "") ||
      tx.validator === tx.operatorPublicKey ||
      !HEX_64.test(tx.identityCommitment ?? "") || tx.identityCommitment === ZERO_REGISTRATION_COMMITMENT_V3 ||
      !HEX_128.test(tx.signatureValidator ?? "") || !HEX_128.test(tx.signatureOperator ?? "")) {
    fail("BAD_VALIDATOR_REGISTRATION", "طلب تسجيل المشغل غير صالح.");
  }
  return {
    type: "validator-register",
    chainId: tx.chainId,
    validator: tx.validator,
    operatorPublicKey: tx.operatorPublicKey,
    identityCommitment: tx.identityCommitment,
    signatureValidator: tx.signatureValidator,
    signatureOperator: tx.signatureOperator,
  };
}

export function validatorRegistrationMessageV3(tx) {
  const normalized = normalizeValidatorRegistrationV3({
    ...tx,
    signatureValidator: "0".repeat(128),
    signatureOperator: "0".repeat(128),
  });
  return canonicalJson({
    domain: VALIDATOR_REGISTRATION_V3_DOMAIN,
    chainId: normalized.chainId,
    validator: normalized.validator,
    operatorPublicKey: normalized.operatorPublicKey,
    operatorCommitment: operatorCommitmentV3(normalized.operatorPublicKey),
    operatorGroupCommitment: operatorGroupCommitmentV3(normalized.operatorPublicKey),
    identityCommitment: normalized.identityCommitment,
  });
}

export async function applyValidatorRegistrationV3(state, txRaw, chainId) {
  const tx = normalizeValidatorRegistrationV3(txRaw);
  if (tx.chainId !== chainId) fail("VALIDATOR_REGISTRATION_CHAIN_MISMATCH", "طلب التسجيل موقّع لشبكة مختلفة.");
  if (!(state.validatorRegistry instanceof Map) || !(state.stakes instanceof Map) || !(state.jailed instanceof Set)) {
    fail("VALIDATOR_REGISTRATION_REQUIRES_V3", "تسجيل المشغل يتطلب حالة إجماع V3.");
  }
  if (!state.stakes.has(tx.validator) || state.jailed.has(tx.validator)) {
    fail("VALIDATOR_REGISTRATION_VALIDATOR_INACTIVE", "المدقق غير مسجل أو غير نشط.");
  }
  if (state.stakes.has(tx.operatorPublicKey)) {
    fail("VALIDATOR_OPERATOR_KEY_CONFLICTS_WITH_VALIDATOR", "لا يجوز استخدام مفتاح مدقق كمفتاح مشغل.");
  }
  const record = state.validatorRegistry.get(tx.validator);
  if (!record || record.status !== "active" ||
      record.operatorCommitment !== ZERO_REGISTRATION_COMMITMENT_V3 ||
      record.identityCommitment !== ZERO_REGISTRATION_COMMITMENT_V3 ||
      record.operatorGroupCommitment !== ZERO_REGISTRATION_COMMITMENT_V3) {
    fail("VALIDATOR_REGISTRATION_ALREADY_ENROLLED", "تم تسجيل هوية المشغل لهذا المدقق مسبقاً.");
  }
  const operatorCommitment = operatorCommitmentV3(tx.operatorPublicKey);
  const operatorGroupCommitment = operatorGroupCommitmentV3(tx.operatorPublicKey);
  for (const [validator, other] of state.validatorRegistry) {
    if (validator === tx.validator) continue;
    if (other.operatorCommitment === operatorCommitment ||
        other.operatorGroupCommitment === operatorGroupCommitment) {
      fail("VALIDATOR_OPERATOR_KEY_ALREADY_BOUND", "مفتاح المشغل مرتبط بمدقق آخر.");
    }
    // Prevent reuse of the same self-asserted identity claim across validator keys.
    // This is a duplicate-claim guard only; it does not prove real-world identity or stop
    // an attacker from creating multiple distinct claims.
    if (other.identityCommitment === tx.identityCommitment) {
      fail("VALIDATOR_IDENTITY_CLAIM_ALREADY_BOUND", "مطالبة الهوية مرتبطة بمدقق آخر.");
    }
  }
  const message = validatorRegistrationMessageV3(tx);
  if (!(await verifyText(tx.validator, message, tx.signatureValidator)) ||
      !(await verifyText(tx.operatorPublicKey, message, tx.signatureOperator))) {
    fail("VALIDATOR_REGISTRATION_PROOF_INVALID", "إثبات امتلاك مفاتيح المدقق والمشغل غير صحيح.");
  }
  state.validatorRegistry.set(tx.validator, {
    ...record,
    operatorCommitment,
    identityCommitment: tx.identityCommitment,
    operatorGroupCommitment,
  });
  return state.validatorRegistry.get(tx.validator);
}
