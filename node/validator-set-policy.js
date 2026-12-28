// PIECE 22: validator-set change safety layer.
//
// This is an isolated policy module. The policy flag defaults OFF and is
// validated before any use. It is not wired into ChainNode, CLI or consensus.
// FinalityTracker remains the single place that records the validator set of a
// finalized block; this module checks that certificates, votes and blocks stay
// bound to the epoch set that produced them, and that a set change cannot lower
// quorum.
import { createHash } from "node:crypto";
import { hasQuorum } from "../chain/weights.js";

export const VALIDATOR_SET_VERSION = "piece22-validator-set-v1";
export const VALIDATOR_SET_DOMAIN = "SNN-P22-VALIDATOR-SET-v1";

export const DEFAULT_VALIDATOR_SET_POLICY = Object.freeze({
  enabled: false,
  maxPendingChanges: 1,
  requireQuorumNonDecrease: true,
});

export const VALIDATOR_SET_CODES = Object.freeze({
  policyInvalid: "VALIDATOR_SET_POLICY_INVALID",
  policyDisabled: "VALIDATOR_SET_POLICY_DISABLED",
  setInvalid: "VALIDATOR_SET_INVALID",
  epochInvalid: "VALIDATOR_SET_EPOCH_INVALID",
  heightInvalid: "VALIDATOR_SET_HEIGHT_INVALID",
  changeInvalid: "VALIDATOR_SET_CHANGE_INVALID",
  changeStale: "VALIDATOR_SET_CHANGE_STALE",
  changePending: "VALIDATOR_SET_CHANGE_PENDING",
  changeHeightMismatch: "VALIDATOR_SET_CHANGE_HEIGHT_MISMATCH",
  changeDuplicate: "VALIDATOR_SET_CHANGE_DUPLICATE",
  epochMismatch: "VALIDATOR_SET_EPOCH_MISMATCH",
  signerOutsideEpoch: "VALIDATOR_SET_SIGNER_OUTSIDE_EPOCH",
  quorumDowngrade: "VALIDATOR_SET_QUORUM_DOWNGRADE",
  certificateInvalid: "VALIDATOR_SET_CERTIFICATE_INVALID",
  certificateEpochMismatch: "VALIDATOR_SET_CERTIFICATE_EPOCH_MISMATCH",
  certificateNoQuorum: "VALIDATOR_SET_CERTIFICATE_NO_QUORUM",
  finalitySetMismatch: "VALIDATOR_SET_FINALITY_MISMATCH",
  chainInvalid: "VALIDATOR_SET_CHAIN_INVALID",
});

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 256;
}

function digest(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function canonical(value) {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value !== null && typeof value === "object") {
    return "{" + Object.keys(value).sort()
      .map((key) => JSON.stringify(key) + ":" + canonical(value[key])).join(",") + "}";
  }
  return JSON.stringify(value);
}

function normalizeEpoch(epoch) {
  if (!Number.isSafeInteger(epoch) || epoch < 0) fail(VALIDATOR_SET_CODES.epochInvalid);
  return epoch;
}

function normalizeHeight(height) {
  if (!Number.isSafeInteger(height) || height < 0) fail(VALIDATOR_SET_CODES.heightInvalid);
  return height;
}

function toWeight(value) {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value)) return BigInt(value);
  fail(VALIDATOR_SET_CODES.setInvalid);
}

function normalizeSet(set) {
  if (!Array.isArray(set) || set.length === 0) fail(VALIDATOR_SET_CODES.setInvalid);
  const seen = new Set();
  const entries = [];
  for (const raw of set) {
    let validator;
    let weight;
    if (typeof raw === "string") {
      validator = raw;
      weight = 1n;
    } else if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
      validator = raw.validator;
      weight = toWeight(raw.weight ?? 1);
    } else {
      fail(VALIDATOR_SET_CODES.setInvalid);
    }
    if (!nonEmptyString(validator) || seen.has(validator) || weight <= 0n) {
      fail(VALIDATOR_SET_CODES.setInvalid);
    }
    seen.add(validator);
    entries.push(Object.freeze({ validator, weight }));
  }
  entries.sort((a, b) => a.validator.localeCompare(b.validator));
  return Object.freeze(entries);
}

export function normalizeValidatorSetPolicy(options = {}) {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    fail(VALIDATOR_SET_CODES.policyInvalid);
  }
  const enabled = options.enabled ?? DEFAULT_VALIDATOR_SET_POLICY.enabled;
  if (typeof enabled !== "boolean") fail(VALIDATOR_SET_CODES.policyInvalid);
  const maxPendingChanges = options.maxPendingChanges ?? DEFAULT_VALIDATOR_SET_POLICY.maxPendingChanges;
  if (!Number.isSafeInteger(maxPendingChanges) || maxPendingChanges < 1 || maxPendingChanges > 16) {
    fail(VALIDATOR_SET_CODES.policyInvalid);
  }
  const requireQuorumNonDecrease = options.requireQuorumNonDecrease ??
    DEFAULT_VALIDATOR_SET_POLICY.requireQuorumNonDecrease;
  if (typeof requireQuorumNonDecrease !== "boolean") fail(VALIDATOR_SET_CODES.policyInvalid);
  return Object.freeze({ enabled, maxPendingChanges, requireQuorumNonDecrease });
}

function assertEnabled(policy) {
  if (!policy.enabled) fail(VALIDATOR_SET_CODES.policyDisabled);
}

export function setTotalWeight(set) {
  const normalized = normalizeSet(set);
  return normalized.reduce((sum, entry) => sum + entry.weight, 0n);
}

// Minimum power that satisfies hasQuorum(power, total): strictly more than 2/3.
export function quorumThreshold(total) {
  if (typeof total !== "bigint" || total <= 0n) fail(VALIDATOR_SET_CODES.setInvalid);
  return (total * 2n) / 3n + 1n;
}

export function setDigest(set) {
  const normalized = normalizeSet(set);
  return digest(`${VALIDATOR_SET_DOMAIN}|${canonical(normalized.map((entry) => ({
    validator: entry.validator,
    weight: entry.weight.toString(),
  })))}`);
}

function assertSignerInSet(epochSet, signer) {
  const set = normalizeSet(epochSet);
  if (!nonEmptyString(signer)) fail(VALIDATOR_SET_CODES.certificateInvalid);
  if (!set.some((entry) => entry.validator === signer)) {
    fail(VALIDATOR_SET_CODES.signerOutsideEpoch);
  }
  return true;
}

export class ValidatorSetController {
  #policy;
  #pending = new Map();
  #applied = new Map();

  constructor(policyInput = {}) {
    this.#policy = normalizeValidatorSetPolicy(policyInput);
  }

  get policy() {
    return this.#policy;
  }

  // Validate a proposed change. The change stays pending while lower heights are
  // pending finality; certificates for those heights remain bound to the old set.
  proposeSetChange({ currentSet, nextSet, currentEpoch = 0, effectiveHeight, finality = null, changeId = null } = {}) {
    assertEnabled(this.#policy);
    const current = normalizeSet(currentSet);
    const next = normalizeSet(nextSet);
    const epoch = normalizeEpoch(currentEpoch);
    const height = normalizeHeight(effectiveHeight);
    if (height < 1) fail(VALIDATOR_SET_CODES.heightInvalid);
    const finalityHeight = finality && Number.isSafeInteger(finality.finalizedHeight)
      ? finality.finalizedHeight : 0;
    if (height <= finalityHeight) fail(VALIDATOR_SET_CODES.changeStale);
    if (this.#policy.requireQuorumNonDecrease) {
      const currentTotal = current.reduce((sum, entry) => sum + entry.weight, 0n);
      const nextTotal = next.reduce((sum, entry) => sum + entry.weight, 0n);
      if (nextTotal < currentTotal ||
          quorumThreshold(nextTotal) < quorumThreshold(currentTotal)) {
        fail(VALIDATOR_SET_CODES.quorumDowngrade);
      }
    }
    const currentDigest = setDigest(current);
    const nextDigest = setDigest(next);
    const id = changeId ?? digest(`${VALIDATOR_SET_DOMAIN}|change|${currentDigest}|${nextDigest}|${epoch}|${height}`);
    if (!nonEmptyString(id)) fail(VALIDATOR_SET_CODES.changeInvalid);
    if (this.#applied.has(id)) fail(VALIDATOR_SET_CODES.changeDuplicate);
    if (this.#pending.has(id)) {
      const prior = this.#pending.get(id);
      if (prior.currentEpoch === epoch && prior.effectiveHeight === height &&
          prior.currentDigest === currentDigest && prior.nextDigest === nextDigest) {
        return Object.freeze({ ...prior, duplicate: true });
      }
      fail(VALIDATOR_SET_CODES.changePending);
    }
    if (this.#pending.size >= this.#policy.maxPendingChanges) {
      fail(VALIDATOR_SET_CODES.changePending);
    }
    const change = Object.freeze({
      changeId: id,
      currentSet: current,
      nextSet: next,
      currentEpoch: epoch,
      nextEpoch: epoch + 1,
      effectiveHeight: height,
      currentDigest,
      nextDigest,
      changeDigest: digest(`${VALIDATOR_SET_DOMAIN}|${id}|${currentDigest}|${nextDigest}|${epoch}|${height}`),
      duplicate: false,
    });
    this.#pending.set(id, change);
    return change;
  }

  pendingChanges() {
    return Object.freeze([...this.#pending.values()].sort((a, b) => a.changeId.localeCompare(b.changeId)));
  }

  // Verify a quorum certificate. The certificate must name the epoch that
  // produced it, and every signer must belong to that epoch's set.
  verifyCertificate({ certificate, epoch, epochSet } = {}) {
    assertEnabled(this.#policy);
    const expectedEpoch = normalizeEpoch(epoch);
    const set = normalizeSet(epochSet);
    if (certificate === null || typeof certificate !== "object" || Array.isArray(certificate)) {
      fail(VALIDATOR_SET_CODES.certificateInvalid);
    }
    if (!Number.isSafeInteger(certificate.epoch) || certificate.epoch !== expectedEpoch) {
      fail(VALIDATOR_SET_CODES.certificateEpochMismatch);
    }
    const signatures = certificate.signatures;
    if (!Array.isArray(signatures) || signatures.length === 0) {
      fail(VALIDATOR_SET_CODES.certificateInvalid);
    }
    const weights = new Map(set.map((entry) => [entry.validator, entry.weight]));
    const seen = new Set();
    let power = 0n;
    const signers = [];
    for (const raw of signatures) {
      const validator = typeof raw === "string" ? raw : raw?.validator;
      if (!nonEmptyString(validator) || seen.has(validator)) {
        fail(VALIDATOR_SET_CODES.certificateInvalid);
      }
      if (!weights.has(validator)) fail(VALIDATOR_SET_CODES.signerOutsideEpoch);
      seen.add(validator);
      signers.push(validator);
      power += weights.get(validator);
    }
    signers.sort();
    const total = set.reduce((sum, entry) => sum + entry.weight, 0n);
    if (!hasQuorum(power, total)) fail(VALIDATOR_SET_CODES.certificateNoQuorum);
    return Object.freeze({
      epoch: expectedEpoch,
      power,
      total,
      signers: Object.freeze(signers),
      certificateDigest: digest(`${VALIDATOR_SET_DOMAIN}|cert|${expectedEpoch}|${signers.join(",")}|${power}|${total}`),
    });
  }

  assertVoteAllowed({ vote, epoch, epochSet } = {}) {
    assertEnabled(this.#policy);
    const expectedEpoch = normalizeEpoch(epoch);
    if (vote === null || typeof vote !== "object" || Array.isArray(vote)) {
      fail(VALIDATOR_SET_CODES.certificateInvalid);
    }
    if (vote.epoch !== undefined && vote.epoch !== expectedEpoch) {
      fail(VALIDATOR_SET_CODES.epochMismatch);
    }
    assertSignerInSet(epochSet, vote.validator ?? vote.signer);
    return true;
  }

  assertBlockSignerAllowed({ block, epoch, epochSet } = {}) {
    assertEnabled(this.#policy);
    const expectedEpoch = normalizeEpoch(epoch);
    if (block === null || typeof block !== "object" || Array.isArray(block)) {
      fail(VALIDATOR_SET_CODES.certificateInvalid);
    }
    if (block.epoch !== undefined && block.epoch !== expectedEpoch) {
      fail(VALIDATOR_SET_CODES.epochMismatch);
    }
    assertSignerInSet(epochSet, block.proposer ?? block.validator ?? block.signer);
    return true;
  }

  // Record a finalized set-change block. The certificate must be bound to the
  // current epoch set. FinalityTracker records the set that finalized the block.
  // A repeated redelivery for the same block height/hash is idempotent.
  recordFinalizedChange({ changeId, finality, height, hash, round, certificate } = {}) {
    assertEnabled(this.#policy);
    if (!finality || typeof finality.recordCommitment !== "function") {
      fail(VALIDATOR_SET_CODES.certificateInvalid);
    }
    const blockHeight = normalizeHeight(height);
    if (!nonEmptyString(hash)) fail(VALIDATOR_SET_CODES.certificateInvalid);
    const priorCommit = finality.commits?.get?.(blockHeight);
    if (priorCommit) {
      if (priorCommit.hash !== hash) fail("FINALITY_CONFLICT");
      const applied = this.#applied.get(changeId) ?? null;
      this.#pending.delete(changeId);
      return Object.freeze({ applied: true, duplicate: true, changeId, finalizedSet: applied?.nextSet ?? null });
    }
    if (typeof changeId === "string" && this.#applied.has(changeId)) {
      const applied = this.#applied.get(changeId);
      if (applied.height === blockHeight && applied.hash === hash) {
        return Object.freeze({ applied: true, duplicate: true, changeId, finalizedSet: applied.nextSet });
      }
      fail(VALIDATOR_SET_CODES.changeDuplicate);
    }
    const change = this.#pending.get(changeId);
    if (!change) fail(VALIDATOR_SET_CODES.changeInvalid);
    if (blockHeight !== change.effectiveHeight) fail(VALIDATOR_SET_CODES.changeHeightMismatch);
    const verified = this.verifyCertificate({
      certificate,
      epoch: change.currentEpoch,
      epochSet: change.currentSet,
    });
    const entry = finality.recordCommitment({
      height: blockHeight,
      hash,
      round,
      power: verified.power,
      total: verified.total,
      certificate: certificate.signatures,
      validators: change.currentSet.map((item) => item.validator),
    });
    this.#pending.delete(changeId);
    const applied = Object.freeze({
      changeId,
      height: blockHeight,
      hash,
      nextSet: change.nextSet,
      nextEpoch: change.nextEpoch,
      changeDigest: change.changeDigest,
    });
    this.#applied.set(changeId, applied);
    return Object.freeze({
      applied: true,
      duplicate: false,
      changeId,
      finalizedSet: change.nextSet,
      commitment: entry,
    });
  }
}

// Deterministic effective set for the next height from committed chain state.
// Same chain state gives the same set and digest on every node. FinalityTracker
// remains the record of the set that finalized each block; when a finality
// tracker is supplied, the latest finalized validator list must match the epoch
// set that certified that height.
export function deriveEffectiveValidatorSet({
  policy = {},
  genesisSet,
  blocks,
  finalizedHeight,
  finality = null,
} = {}) {
  const normalizedPolicy = normalizeValidatorSetPolicy(policy);
  assertEnabled(normalizedPolicy);
  let current = normalizeSet(genesisSet);
  if (!Array.isArray(blocks) || blocks.length === 0) fail(VALIDATOR_SET_CODES.chainInvalid);
  const finalized = normalizeHeight(finalizedHeight);
  if (finalized >= blocks.length) fail(VALIDATOR_SET_CODES.chainInvalid);
  let epoch = 0;
  let previousEpochSet = current;
  const appliedChanges = [];
  let lastHeightSet = current;
  for (let height = 1; height <= finalized; height += 1) {
    const block = blocks[height];
    if (block === null || typeof block !== "object" || typeof block.hash !== "string") {
      fail(VALIDATOR_SET_CODES.chainInvalid);
    }
    const change = block.validatorSetChange;
    if (change === undefined || change === null) {
      lastHeightSet = current;
      continue;
    }
    if (typeof change !== "object" || Array.isArray(change)) fail(VALIDATOR_SET_CODES.changeInvalid);
    const next = normalizeSet(change.nextSet);
    if (normalizedPolicy.requireQuorumNonDecrease) {
      const currentTotal = current.reduce((sum, entry) => sum + entry.weight, 0n);
      const nextTotal = next.reduce((sum, entry) => sum + entry.weight, 0n);
      if (nextTotal < currentTotal ||
          quorumThreshold(nextTotal) < quorumThreshold(currentTotal)) {
        fail(VALIDATOR_SET_CODES.quorumDowngrade);
      }
    }
    const changeDigest = digest(`${VALIDATOR_SET_DOMAIN}|chain-change|${height}|${block.hash}|${setDigest(current)}|${setDigest(next)}`);
    appliedChanges.push(Object.freeze({
      height,
      hash: block.hash,
      epoch: epoch + 1,
      changeDigest,
    }));
    previousEpochSet = current;
    current = next;
    epoch += 1;
    lastHeightSet = previousEpochSet;
  }
  if (finality && finality.finalizedHeight > 0) {
    if (!Array.isArray(finality.finalizedValidators)) {
      fail(VALIDATOR_SET_CODES.finalitySetMismatch);
    }
    const recorded = [...finality.finalizedValidators].sort();
    const expectedSet = (finalized === 0 ? current : lastHeightSet)
      .map((entry) => entry.validator).sort();
    if (recorded.length > 0 || expectedSet.length > 0) {
      if (recorded.length !== expectedSet.length ||
          recorded.some((value, index) => value !== expectedSet[index])) {
        fail(VALIDATOR_SET_CODES.finalitySetMismatch);
      }
    }
  }
  return Object.freeze({
    version: VALIDATOR_SET_VERSION,
    epoch,
    set: current,
    digest: setDigest(current),
    totalWeight: current.reduce((sum, entry) => sum + entry.weight, 0n),
    quorumThreshold: quorumThreshold(current.reduce((sum, entry) => sum + entry.weight, 0n)),
    appliedChanges: Object.freeze(appliedChanges),
  });
}
