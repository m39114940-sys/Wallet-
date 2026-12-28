// PIECE 21: fair, deterministic verification-duty assignment.
//
// The assignment seed is derived through the merged Piece 20 construction
// (chain/hybrid-elections.js, SNN-HYBRID-ELECTION-RANDOMNESS-v1) from committed
// chain data and the duty-roster commitment. This module does not create a new
// randomness source: it only separates draw positions with the election draw
// domain and a deterministic roster commitment.
import { createHash } from "node:crypto";
import {
  deriveElectionRandomness,
  ELECTION_DRAW_DOMAIN,
  ELECTION_RANDOMNESS_DOMAIN,
} from "../chain/hybrid-elections.js";
import {
  NETWORK_ROLES,
  ANCHOR_TRUST_TIERS,
  anchorTierPolicy,
  roleAllowedOnPlatform,
  assertConflictFreeDuties,
} from "./role-trust-model.js";

const HASH = /^[0-9a-f]{64}$/;
const ROSTER_DOMAIN = "SNN-P21-DUTY-ROSTER-v1";
const ASSIGNMENT_DOMAIN = "SNN-P21-VERIFY-ASSIGNMENT-v1";
const MAX_ASSIGNMENT_PARTICIPANTS = 10_000;
const MAX_SLOTS = 100;

export const ASSIGNMENT_CODES = Object.freeze({
  configInvalid: "ASSIGNMENT_CONFIG_INVALID",
  rosterInvalid: "ASSIGNMENT_ROSTER_INVALID",
  randomnessUnavailable: "ASSIGNMENT_RANDOMNESS_UNAVAILABLE",
  randomnessMismatch: "ASSIGNMENT_RANDOMNESS_MISMATCH",
  tierNotQuorum: "ASSIGNMENT_TIER_NOT_QUORUM",
  insufficientEligible: "ASSIGNMENT_INSUFFICIENT_ELIGIBLE",
  inactiveParticipant: "ASSIGNMENT_INACTIVE_PARTICIPANT",
  conflict: "ASSIGNMENT_CONFLICT_OF_INTEREST",
  operatorCap: "ASSIGNMENT_OPERATOR_CAP",
  operatorDuplicate: "ASSIGNMENT_OPERATOR_DUPLICATE",
  digestMismatch: "ASSIGNMENT_DIGEST_MISMATCH",
  roundMismatch: "ASSIGNMENT_ROUND_MISMATCH",
  noDuties: "ASSIGNMENT_NO_DUTIES",
});

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function digest(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function canonical(value) {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value !== null && typeof value === "object") {
    return "{" + Object.keys(value).sort()
      .map((key) => JSON.stringify(key) + ":" + canonical(value[key])).join(",") + "}";
  }
  return JSON.stringify(value);
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function validateParent(parent, height) {
  if (parent === null || typeof parent !== "object" || Array.isArray(parent) ||
      !Number.isSafeInteger(parent.height) || parent.height < 0 ||
      typeof parent.hash !== "string" || !HASH.test(parent.hash)) {
    fail(ASSIGNMENT_CODES.randomnessUnavailable);
  }
  if (parent.height !== height - 1) fail(ASSIGNMENT_CODES.randomnessMismatch);
}

function normalizeHistory(history) {
  if (history === null || typeof history !== "object" || Array.isArray(history)) {
    fail(ASSIGNMENT_CODES.rosterInvalid);
  }
  const normalized = {};
  for (const key of Object.keys(history).sort()) {
    if (!nonEmptyString(key) || !Number.isSafeInteger(history[key]) || history[key] < 0) {
      fail(ASSIGNMENT_CODES.rosterInvalid);
    }
    normalized[key] = history[key];
  }
  return normalized;
}

function normalizeParticipants(participants) {
  if (!Array.isArray(participants) || participants.length === 0 ||
      participants.length > MAX_ASSIGNMENT_PARTICIPANTS) {
    fail(ASSIGNMENT_CODES.rosterInvalid);
  }
  const seenIds = new Set();
  const seenKeys = new Set();
  const active = [];
  const excluded = [];
  for (const raw of participants) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      fail(ASSIGNMENT_CODES.rosterInvalid);
    }
    if (!nonEmptyString(raw.participantId) || !nonEmptyString(raw.operatorId) ||
        typeof raw.role !== "string" || typeof raw.publicKey !== "string" || !HASH.test(raw.publicKey)) {
      fail(ASSIGNMENT_CODES.rosterInvalid);
    }
    if (seenIds.has(raw.participantId) || seenKeys.has(raw.publicKey)) {
      fail(ASSIGNMENT_CODES.rosterInvalid);
    }
    seenIds.add(raw.participantId);
    seenKeys.add(raw.publicKey);
    if (raw.role !== NETWORK_ROLES.VALIDATOR && raw.role !== NETWORK_ROLES.ANCHOR) {
      fail(ASSIGNMENT_CODES.rosterInvalid);
    }
    if (raw.role === NETWORK_ROLES.ANCHOR) {
      let tier;
      try {
        tier = anchorTierPolicy(raw.trustTier);
      } catch {
        fail(ASSIGNMENT_CODES.rosterInvalid);
      }
      if (!tier.quorumEligible) {
        excluded.push(Object.freeze({
          participantId: raw.participantId,
          operatorId: raw.operatorId,
          reasonCode: ASSIGNMENT_CODES.tierNotQuorum,
        }));
        continue;
      }
    }
    if (raw.platform !== undefined && !roleAllowedOnPlatform(raw.role, raw.platform)) {
      fail(ASSIGNMENT_CODES.rosterInvalid);
    }
    if (raw.status !== undefined && raw.status !== "active") {
      excluded.push(Object.freeze({
        participantId: raw.participantId,
        operatorId: raw.operatorId,
        reasonCode: ASSIGNMENT_CODES.inactiveParticipant,
      }));
      continue;
    }
    active.push(Object.freeze({
      participantId: raw.participantId,
      operatorId: raw.operatorId,
      role: raw.role,
      publicKey: raw.publicKey,
      trustTier: raw.role === NETWORK_ROLES.ANCHOR ? raw.trustTier : null,
    }));
  }
  return {
    active: active.sort((a, b) => a.participantId.localeCompare(b.participantId)),
    excluded: excluded.sort((a, b) => a.participantId.localeCompare(b.participantId)),
  };
}

function tieBreak(seed, label) {
  return digest(`${ELECTION_DRAW_DOMAIN}|${seed}|${label}`);
}

function sortedHistory(counts, original) {
  const out = {};
  const keys = new Set([...Object.keys(original), ...counts.keys()]);
  for (const key of [...keys].sort()) out[key] = counts.get(key) ?? 0;
  return Object.freeze(out);
}

// Assign validator verification duties and anchor attestation duties for one
// committed height/round. History counts are supplied by the caller from
// committed chain state, and the least-assigned eligible participant is picked
// first with seeded tie-breaks. One participant and one operator get at most
// maxDutiesPerOperatorPerRound duty per round, so a party cannot choose its own
// easy work or be double-counted.
export function assignVerificationDuties({
  chainId, genesisHash, height, round, parent, participants, history = {},
  validatorSlots = 1, anchorSlots = 1, producerOperatorId = null,
  segmentOwnerOperatorId = null, maxDutiesPerOperatorPerRound = 1,
} = {}) {
  if (!nonEmptyString(chainId) || typeof genesisHash !== "string" || !HASH.test(genesisHash) ||
      !Number.isSafeInteger(height) || height < 1 || !Number.isSafeInteger(round) || round < 0) {
    fail(ASSIGNMENT_CODES.randomnessUnavailable);
  }
  validateParent(parent, height);
  if (!Number.isSafeInteger(validatorSlots) || validatorSlots < 0 || validatorSlots > MAX_SLOTS ||
      !Number.isSafeInteger(anchorSlots) || anchorSlots < 0 || anchorSlots > MAX_SLOTS ||
      validatorSlots + anchorSlots === 0) {
    fail(ASSIGNMENT_CODES.noDuties);
  }
  if (!Number.isSafeInteger(maxDutiesPerOperatorPerRound) ||
      maxDutiesPerOperatorPerRound < 1 || maxDutiesPerOperatorPerRound > MAX_SLOTS) {
    fail(ASSIGNMENT_CODES.configInvalid);
  }
  if (producerOperatorId !== null && !nonEmptyString(producerOperatorId)) {
    fail(ASSIGNMENT_CODES.rosterInvalid);
  }
  if (segmentOwnerOperatorId !== null && !nonEmptyString(segmentOwnerOperatorId)) {
    fail(ASSIGNMENT_CODES.rosterInvalid);
  }
  const roster = normalizeParticipants(participants);
  const historyBefore = normalizeHistory(history);
  const rosterCommitment = digest(`${ROSTER_DOMAIN}|${canonical({
    chainId,
    genesisHash,
    height,
    round,
    candidates: roster.active,
  })}`);
  const randomness = deriveElectionRandomness({
    chainId,
    genesisHash,
    height,
    round,
    parent: { height: parent.height, hash: parent.hash },
    candidateSetCommitment: rosterCommitment,
  });

  const counts = new Map(Object.entries(historyBefore));
  const usedParticipants = new Set();
  const operatorDuties = new Map();
  const slots = [];
  for (let i = 0; i < validatorSlots; i += 1) {
    slots.push({ role: NETWORK_ROLES.VALIDATOR, slot: `validator-${i}`, index: slots.length });
  }
  for (let i = 0; i < anchorSlots; i += 1) {
    slots.push({ role: NETWORK_ROLES.ANCHOR, slot: `anchor-${i}`, index: slots.length });
  }
  slots.sort((a, b) => tieBreak(randomness.seed, `slot-order|${a.slot}`)
    .localeCompare(tieBreak(randomness.seed, `slot-order|${b.slot}`)));

  const assignments = [];
  for (const slot of slots) {
    const roleCandidates = roster.active.filter((candidate) => candidate.role === slot.role);
    if (roleCandidates.length === 0) {
      if (roster.excluded.some((entry) => entry.reasonCode === ASSIGNMENT_CODES.tierNotQuorum)) {
        fail(ASSIGNMENT_CODES.tierNotQuorum);
      }
      fail(ASSIGNMENT_CODES.insufficientEligible);
    }
    let candidates = roleCandidates.filter((candidate) => {
      if (producerOperatorId !== null && candidate.operatorId === producerOperatorId) return false;
      if (slot.role === NETWORK_ROLES.ANCHOR && segmentOwnerOperatorId !== null &&
          candidate.operatorId === segmentOwnerOperatorId) return false;
      return true;
    });
    if (candidates.length === 0) fail(ASSIGNMENT_CODES.conflict);
    candidates = candidates.filter((candidate) => !usedParticipants.has(candidate.participantId));
    if (candidates.length === 0) fail(ASSIGNMENT_CODES.insufficientEligible);
    candidates = candidates.filter((candidate) =>
      (operatorDuties.get(candidate.operatorId) ?? 0) < maxDutiesPerOperatorPerRound);
    if (candidates.length === 0) fail(ASSIGNMENT_CODES.operatorCap);
    candidates.sort((a, b) => {
      const countDelta = (counts.get(a.participantId) ?? 0) - (counts.get(b.participantId) ?? 0);
      if (countDelta !== 0) return countDelta;
      const aTie = tieBreak(randomness.seed, `choice|${slot.role}|${slot.slot}|${a.publicKey}`);
      const bTie = tieBreak(randomness.seed, `choice|${slot.role}|${slot.slot}|${b.publicKey}`);
      return aTie.localeCompare(bTie);
    });
    const selected = candidates[0];
    assignments.push(Object.freeze({
      slot: slot.slot,
      role: slot.role,
      duty: slot.role === NETWORK_ROLES.VALIDATOR ? "verify-validator" : "attest-anchor",
      participantId: selected.participantId,
      operatorId: selected.operatorId,
      publicKey: selected.publicKey,
      height,
      round,
    }));
    usedParticipants.add(selected.participantId);
    operatorDuties.set(selected.operatorId, (operatorDuties.get(selected.operatorId) ?? 0) + 1);
    counts.set(selected.participantId, (counts.get(selected.participantId) ?? 0) + 1);
  }

  const dutiesForConflict = [
    ...(producerOperatorId === null ? [] : [{
      operatorId: producerOperatorId,
      role: NETWORK_ROLES.PRODUCER,
      height,
      round,
    }]),
    ...assignments.map((entry) => ({
      operatorId: entry.operatorId,
      role: entry.role,
      height,
      round,
      segmentOwnerOperatorId: entry.role === NETWORK_ROLES.ANCHOR ? segmentOwnerOperatorId : null,
      blockProducerOperatorId: entry.role === NETWORK_ROLES.ANCHOR ? producerOperatorId : null,
    })),
  ];
  try {
    assertConflictFreeDuties(dutiesForConflict);
  } catch {
    fail(ASSIGNMENT_CODES.conflict);
  }

  const historyAfter = sortedHistory(counts, historyBefore);
  const body = {
    version: 1,
    domain: ASSIGNMENT_DOMAIN,
    chainId,
    genesisHash,
    height,
    round,
    parentHeight: parent.height,
    parentHash: parent.hash,
    rosterCommitment,
    seed: randomness.seed,
    randomnessDomain: ELECTION_RANDOMNESS_DOMAIN,
    historyBefore,
    historyAfter,
    assignments,
    excluded: roster.excluded,
    maxDutiesPerOperatorPerRound,
  };
  const assignmentDigest = digest(canonical(body));
  return Object.freeze({
    ...body,
    randomness,
    assignmentDigest,
  });
}

export function verifyVerificationAssignment(assignment, inputs = {}) {
  if (assignment === null || typeof assignment !== "object" || Array.isArray(assignment) ||
      typeof assignment.assignmentDigest !== "string" || !HASH.test(assignment.assignmentDigest)) {
    fail(ASSIGNMENT_CODES.digestMismatch);
  }
  for (const field of ["chainId", "genesisHash", "height", "round"]) {
    if (inputs[field] !== assignment[field]) fail(ASSIGNMENT_CODES.roundMismatch);
  }
  if (inputs.parent === null || typeof inputs.parent !== "object" ||
      inputs.parent.height !== assignment.parentHeight || inputs.parent.hash !== assignment.parentHash) {
    fail(ASSIGNMENT_CODES.roundMismatch);
  }
  let expected;
  try {
    expected = assignVerificationDuties({
      ...inputs,
      history: assignment.historyBefore,
      validatorSlots: assignment.assignments.filter((a) => a.role === NETWORK_ROLES.VALIDATOR).length,
      anchorSlots: assignment.assignments.filter((a) => a.role === NETWORK_ROLES.ANCHOR).length,
      maxDutiesPerOperatorPerRound: assignment.maxDutiesPerOperatorPerRound,
    });
  } catch (error) {
    if (error && typeof error.code === "string") throw error;
    fail(ASSIGNMENT_CODES.digestMismatch);
  }
  if (expected.assignmentDigest !== assignment.assignmentDigest ||
      canonical(expected.assignments) !== canonical(assignment.assignments) ||
      expected.seed !== assignment.seed) {
    fail(ASSIGNMENT_CODES.digestMismatch);
  }
  return expected;
}

// Only independent-operator anchors count toward anchor quorum. Shared-hosting
// and self-hosted single-machine anchors do not reduce the threshold.
export function selectAnchorQuorum({ anchors, threshold } = {}) {
  if (!Array.isArray(anchors) || !Number.isSafeInteger(threshold) || threshold < 1) {
    fail(ASSIGNMENT_CODES.rosterInvalid);
  }
  const sorted = [...anchors].sort((a, b) => String(a.participantId).localeCompare(String(b.participantId)));
  const seenOperators = new Set();
  const selected = [];
  let excludedHigherTier = 0;
  for (const anchor of sorted) {
    if (anchor === null || typeof anchor !== "object" || Array.isArray(anchor) ||
        !nonEmptyString(anchor.participantId) || !nonEmptyString(anchor.operatorId) ||
        typeof anchor.publicKey !== "string" || !HASH.test(anchor.publicKey) ||
        anchor.role !== NETWORK_ROLES.ANCHOR) {
      fail(ASSIGNMENT_CODES.rosterInvalid);
    }
    if (seenOperators.has(anchor.operatorId)) fail(ASSIGNMENT_CODES.operatorDuplicate);
    seenOperators.add(anchor.operatorId);
    let tier;
    try {
      tier = anchorTierPolicy(anchor.trustTier);
    } catch {
      fail(ASSIGNMENT_CODES.rosterInvalid);
    }
    if (!tier.quorumEligible || anchor.trustTier !== ANCHOR_TRUST_TIERS.INDEPENDENT_OPERATOR) {
      excludedHigherTier += 1;
      continue;
    }
    selected.push(Object.freeze({
      participantId: anchor.participantId,
      operatorId: anchor.operatorId,
      role: NETWORK_ROLES.ANCHOR,
      publicKey: anchor.publicKey,
      trustTier: anchor.trustTier,
      quorumEligible: true,
    }));
  }
  if (selected.length < threshold) {
    if (excludedHigherTier > 0) fail(ASSIGNMENT_CODES.tierNotQuorum);
    fail(ASSIGNMENT_CODES.insufficientEligible);
  }
  return Object.freeze(selected.slice(0, threshold));
}
