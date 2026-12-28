import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  NETWORK_ROLES,
  PLATFORMS,
  ANCHOR_TRUST_TIERS,
  ANCHOR_TRUST_TIER_POLICY,
  ROLE_MODEL_CODES,
  validateRoleAssignment,
  assertAnchorQuorumEligible,
  anchorSeatShareBps,
  assertConflictFreeDuties,
  assertNoDutyConflict,
} from "../node/role-trust-model.js";
import {
  PARTICIPANT_CODES,
  normalizeParticipantPolicy,
  registrationChallenge,
  validateRegistration,
  ParticipantRegistry,
} from "../node/participant-registry.js";
import {
  ASSIGNMENT_CODES,
  assignVerificationDuties,
  verifyVerificationAssignment,
  selectAnchorQuorum,
} from "../node/verification-assignment.js";
import {
  ELECTION_RANDOMNESS_DOMAIN,
  deriveElectionRandomness,
} from "../chain/hybrid-elections.js";

const CHAIN = "snn-piece21-test";
const GENESIS = "1".repeat(64);
const POLICY = normalizeParticipantPolicy({
  enabled: true,
  minimumStake: "10",
  minimumAnchorBond: "10",
  outageSuspendAfterRounds: 3,
  outageRecoveryRounds: 2,
});
const CONTEXT = { chainId: CHAIN, phase: "pre-genesis", source: "host-a" };

function code(expected) {
  return (error) => {
    assert.equal(error.code, expected);
    return true;
  };
}

function keypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  return { publicKey: raw, privateKey };
}

function registration({
  participantId,
  operatorId = `op-${participantId}`,
  role = NETWORK_ROLES.VALIDATOR,
  platform = PLATFORMS.SERVER,
  trustTier = null,
  stake = "10",
  bond = "10",
  source = "host-a",
  protocolVersion = POLICY.protocolVersion,
  keys = keypair(),
  chainId = CHAIN,
} = {}) {
  const challenge = registrationChallenge({
    chainId, participantId, operatorId, role, publicKey: keys.publicKey, protocolVersion,
  });
  const signature = sign(null, Buffer.from(challenge, "utf8"), keys.privateKey).toString("hex");
  return {
    participantId,
    operatorId,
    role,
    platform,
    trustTier,
    publicKey: keys.publicKey,
    stake,
    bond,
    protocolVersion,
    source,
    challenge,
    signature,
    keys,
  };
}

function payloadOf(record) {
  const { keys, ...payload } = record;
  return payload;
}

function enroll(registry, record, context = CONTEXT) {
  return registry.enroll(payloadOf(record), context);
}

function dummyParticipant(id, operatorId, role, trustTier = null) {
  return {
    participantId: id,
    operatorId,
    role,
    publicKey: createHash("sha256").update(id).digest("hex"),
    trustTier,
    platform: PLATFORMS.SERVER,
    status: "active",
  };
}

test("P21: role model separates server and phone capabilities and forbids combined powers", () => {
  assert.deepEqual(validateRoleAssignment({
    participantId: "p1", operatorId: "o1", roles: [NETWORK_ROLES.PRODUCER], platform: PLATFORMS.SERVER,
  }).roles, [NETWORK_ROLES.PRODUCER]);
  for (const role of [NETWORK_ROLES.PRODUCER, NETWORK_ROLES.VALIDATOR, NETWORK_ROLES.ANCHOR]) {
    assert.throws(() => validateRoleAssignment({
      participantId: "p1", operatorId: "o1", roles: [role], platform: PLATFORMS.PHONE,
      trustTier: ANCHOR_TRUST_TIERS.INDEPENDENT_OPERATOR,
    }), code(ROLE_MODEL_CODES.platformUnsupported));
  }
  for (const role of [NETWORK_ROLES.MINER, NETWORK_ROLES.WITNESS]) {
    assert.equal(validateRoleAssignment({
      participantId: "p1", operatorId: "o1", roles: [role], platform: PLATFORMS.PHONE,
    }).platform, PLATFORMS.PHONE);
  }
  for (const pair of [
    [NETWORK_ROLES.PRODUCER, NETWORK_ROLES.VALIDATOR],
    [NETWORK_ROLES.PRODUCER, NETWORK_ROLES.ANCHOR],
    [NETWORK_ROLES.VALIDATOR, NETWORK_ROLES.ANCHOR],
    [NETWORK_ROLES.ANCHOR, NETWORK_ROLES.WITNESS],
  ]) {
    assert.throws(() => validateRoleAssignment({
      participantId: "p1", operatorId: "o1", roles: pair, platform: PLATFORMS.SERVER,
      trustTier: ANCHOR_TRUST_TIERS.INDEPENDENT_OPERATOR,
    }), code(ROLE_MODEL_CODES.forbiddenCombination));
  }
  assert.equal(validateRoleAssignment({
    participantId: "p1", operatorId: "o1", roles: [NETWORK_ROLES.MINER, NETWORK_ROLES.WITNESS], platform: PLATFORMS.SERVER,
  }).roles.length, 2);
});

test("P21: anchor trust tiers separate independent quorum members from higher-risk tiers", () => {
  assert.equal(ANCHOR_TRUST_TIER_POLICY[ANCHOR_TRUST_TIERS.INDEPENDENT_OPERATOR].quorumEligible, true);
  assert.equal(ANCHOR_TRUST_TIER_POLICY[ANCHOR_TRUST_TIERS.INDEPENDENT_OPERATOR].maxQuorumFractionBps, 10_000);
  assert.equal(ANCHOR_TRUST_TIER_POLICY[ANCHOR_TRUST_TIERS.SHARED_HOSTING_OPERATOR].quorumEligible, false);
  assert.equal(ANCHOR_TRUST_TIER_POLICY[ANCHOR_TRUST_TIERS.SHARED_HOSTING_OPERATOR].maxQuorumFractionBps, 0);
  assert.equal(ANCHOR_TRUST_TIER_POLICY[ANCHOR_TRUST_TIERS.SELF_HOSTED_SINGLE_MACHINE].quorumEligible, false);
  assert.equal(ANCHOR_TRUST_TIER_POLICY[ANCHOR_TRUST_TIERS.SELF_HOSTED_SINGLE_MACHINE].maxQuorumFractionBps, 0);
  assert.equal(anchorSeatShareBps(ANCHOR_TRUST_TIERS.SHARED_HOSTING_OPERATOR), 3333);
  assert.equal(anchorSeatShareBps(ANCHOR_TRUST_TIERS.SELF_HOSTED_SINGLE_MACHINE), 2500);
  assert.equal(assertAnchorQuorumEligible(ANCHOR_TRUST_TIERS.INDEPENDENT_OPERATOR, 10_000), true);
  assert.throws(() => assertAnchorQuorumEligible(ANCHOR_TRUST_TIERS.SHARED_HOSTING_OPERATOR, 1), code(ROLE_MODEL_CODES.tierNotQuorum));
  assert.throws(() => assertAnchorQuorumEligible(ANCHOR_TRUST_TIERS.SELF_HOSTED_SINGLE_MACHINE, 1), code(ROLE_MODEL_CODES.tierNotQuorum));
  assert.throws(() => assertAnchorQuorumEligible(ANCHOR_TRUST_TIERS.INDEPENDENT_OPERATOR, 10_001), code(ROLE_MODEL_CODES.tierQuorumFraction));
  assert.throws(() => assertAnchorQuorumEligible("unknown"), code(ROLE_MODEL_CODES.tierInvalid));
});

test("P21: participant policy defaults OFF and invalid config fails closed before Genesis", () => {
  const off = normalizeParticipantPolicy({});
  assert.equal(off.enabled, false);
  const payload = payloadOf(registration({ participantId: "v-off" }));
  assert.throws(() => validateRegistration(payload, off, CONTEXT), code(PARTICIPANT_CODES.policyDisabled));
  assert.throws(() => normalizeParticipantPolicy({ maxParticipantsPerOperator: 0 }), code(PARTICIPANT_CODES.policyInvalid));
  assert.throws(() => normalizeParticipantPolicy({ minimumStake: "0" }), code(PARTICIPANT_CODES.policyInvalid));
  assert.throws(() => normalizeParticipantPolicy({ maxParticipantsPerSource: -1 }), code(PARTICIPANT_CODES.policyInvalid));
  assert.throws(() => normalizeParticipantPolicy({ outageRecoveryRounds: -1 }), code(PARTICIPANT_CODES.policyInvalid));
  assert.throws(() => validateRegistration(payload, POLICY, { chainId: CHAIN }), code(PARTICIPANT_CODES.preGenesisRequired));
});

test("P21: valid validator and anchor join accepted with pre-Genesis proof of key control", () => {
  const validator = validateRegistration(payloadOf(registration({ participantId: "v1" })), POLICY, CONTEXT);
  assert.equal(validator.role, NETWORK_ROLES.VALIDATOR);
  assert.equal(validator.stake, "10");
  assert.equal(validator.quorumEligible, false);
  const independent = validateRegistration(payloadOf(registration({
    participantId: "a1", role: NETWORK_ROLES.ANCHOR, trustTier: ANCHOR_TRUST_TIERS.INDEPENDENT_OPERATOR,
  })), POLICY, CONTEXT);
  assert.equal(independent.quorumEligible, true);
  const shared = validateRegistration(payloadOf(registration({
    participantId: "a2", role: NETWORK_ROLES.ANCHOR, trustTier: ANCHOR_TRUST_TIERS.SHARED_HOSTING_OPERATOR,
  })), POLICY, CONTEXT);
  assert.equal(shared.quorumEligible, false);
});

test("P21: join refuses missing/bad identity, unverified key control, bad version and stake/bond", () => {
  const payload = payloadOf(registration({ participantId: "v2" }));
  assert.throws(() => validateRegistration({ ...payload, participantId: undefined }, POLICY, CONTEXT), code(PARTICIPANT_CODES.identityMissing));
  assert.throws(() => validateRegistration({ ...payload, operatorId: "bad operator!" }, POLICY, CONTEXT), code(PARTICIPANT_CODES.identityInvalid));
  assert.throws(() => validateRegistration({ ...payload, protocolVersion: "piece22" }, POLICY, CONTEXT), code(PARTICIPANT_CODES.protocolVersionUnsupported));
  assert.throws(() => validateRegistration({ ...payload, signature: "0".repeat(128) }, POLICY, CONTEXT), code(PARTICIPANT_CODES.keyControlUnverified));
  assert.throws(() => validateRegistration({ ...payload, challenge: "wrong" }, POLICY, CONTEXT), code(PARTICIPANT_CODES.challengeMismatch));
  assert.throws(() => validateRegistration({ ...payload, stake: "9" }, POLICY, CONTEXT), code(PARTICIPANT_CODES.stakeInsufficient));
  const anchorPayload = payloadOf(registration({
    participantId: "a-low", role: NETWORK_ROLES.ANCHOR, trustTier: ANCHOR_TRUST_TIERS.INDEPENDENT_OPERATOR, bond: "0",
  }));
  assert.throws(() => validateRegistration(anchorPayload, POLICY, CONTEXT), code(PARTICIPANT_CODES.bondInsufficient));
  const badTierPayload = payloadOf(registration({
    participantId: "a-bad", role: NETWORK_ROLES.ANCHOR, trustTier: "friend-of-owner",
  }));
  assert.throws(() => validateRegistration(badTierPayload, POLICY, CONTEXT), code(PARTICIPANT_CODES.trustTierInvalid));
  const phonePayload = payloadOf(registration({
    participantId: "p-phone", role: NETWORK_ROLES.PRODUCER, platform: PLATFORMS.PHONE,
  }));
  assert.throws(() => validateRegistration(phonePayload, POLICY, CONTEXT), code(PARTICIPANT_CODES.platformUnsupported));
  assert.throws(() => validateRegistration(payload, POLICY, { ...CONTEXT, source: "bad source!" }), code(PARTICIPANT_CODES.sourceInvalid));
});

test("P21: registry refuses duplicate identities and applies operator/source caps", () => {
  const opRegistry = new ParticipantRegistry({ enabled: true, maxParticipantsPerOperator: 1, maxParticipantsPerSource: 4 });
  enroll(opRegistry, registration({ participantId: "v3", operatorId: "op-shared", source: "host-a" }));
  assert.throws(() => enroll(opRegistry, registration({
    participantId: "v4", operatorId: "op-shared", source: "host-b",
  })), code(PARTICIPANT_CODES.operatorCap));

  const sourceRegistry = new ParticipantRegistry({ enabled: true, maxParticipantsPerOperator: 4, maxParticipantsPerSource: 1 });
  enroll(sourceRegistry, registration({ participantId: "v5", operatorId: "op-a", source: "host-shared" }));
  assert.throws(() => enroll(sourceRegistry, registration({
    participantId: "v6", operatorId: "op-b", source: "host-shared",
  })), code(PARTICIPANT_CODES.sourceCap));

  const duplicateRegistry = new ParticipantRegistry({ enabled: true });
  const duplicate = registration({ participantId: "v-dup", operatorId: "op-dup" });
  enroll(duplicateRegistry, duplicate);
  assert.throws(() => enroll(duplicateRegistry, duplicate), code(PARTICIPANT_CODES.identityDuplicate));
  assert.throws(() => enroll(duplicateRegistry, registration({
    participantId: "v-other", operatorId: "op-other", source: "host-b", keys: duplicate.keys,
  })), code(PARTICIPANT_CODES.identityDuplicate));
});

test("P21: banned, evidence-flagged and equivocation peers are excluded and re-admission is explicit", () => {
  const evidenceRegistry = new ParticipantRegistry({ enabled: true });
  enroll(evidenceRegistry, registration({ participantId: "e1" }));
  assert.throws(() => evidenceRegistry.exclude("e1", { kind: "evidence" }), code(PARTICIPANT_CODES.evidenceMissing));
  assert.equal(evidenceRegistry.exclude("e1", { kind: "evidence", evidence: "evidence:abc", currentRound: 2 }).reasonCode, PARTICIPANT_CODES.evidenceFlagged);
  assert.throws(() => enroll(evidenceRegistry, registration({ participantId: "e1" })), code(PARTICIPANT_CODES.evidenceFlagged));
  assert.throws(() => evidenceRegistry.readmit("e1", { currentRound: 3 }), code(PARTICIPANT_CODES.evidenceFlagged));
  assert.throws(() => evidenceRegistry.readmit("e1", { evidenceCleared: true, currentRound: 3 }), code(PARTICIPANT_CODES.evidenceMissing));
  assert.equal(evidenceRegistry.readmit("e1", {
    evidenceCleared: true, evidenceReference: "clear:1", currentRound: 3,
  }).status, "active");

  const banRegistry = new ParticipantRegistry({ enabled: true });
  enroll(banRegistry, registration({ participantId: "b1" }));
  assert.throws(() => banRegistry.exclude("b1", { kind: "banned" }), code(PARTICIPANT_CODES.evidenceMissing));
  assert.equal(banRegistry.exclude("b1", { kind: "banned", reason: "local ban", currentRound: 1 }).reasonCode, PARTICIPANT_CODES.banned);
  assert.throws(() => enroll(banRegistry, registration({ participantId: "b1" })), code(PARTICIPANT_CODES.banned));
  assert.throws(() => banRegistry.readmit("b1", { currentRound: 2 }), code(PARTICIPANT_CODES.banned));
  assert.equal(banRegistry.readmit("b1", { ownerApproval: true, currentRound: 2 }).status, "active");

  const eqRegistry = new ParticipantRegistry({ enabled: true });
  enroll(eqRegistry, registration({ participantId: "q1" }));
  assert.throws(() => eqRegistry.exclude("q1", { kind: "equivocation" }), code(PARTICIPANT_CODES.evidenceMissing));
  assert.equal(eqRegistry.exclude("q1", { kind: "equivocation", evidence: { digest: "ab".repeat(32) } }).reasonCode, PARTICIPANT_CODES.equivocation);
  assert.throws(() => eqRegistry.readmit("q1", { ownerApproval: true, currentRound: 5 }), code(PARTICIPANT_CODES.equivocation));
  assert.throws(() => enroll(eqRegistry, registration({ participantId: "q1" })), code(PARTICIPANT_CODES.equivocation));
});

test("P21: outage suspension and recovery are deterministic and fail closed", () => {
  const registry = new ParticipantRegistry({
    enabled: true, outageSuspendAfterRounds: 3, outageRecoveryRounds: 2,
  });
  enroll(registry, registration({ participantId: "o1" }));
  assert.equal(registry.reportOutage("o1", { missedRounds: 2, currentRound: 10 }).status, "active");
  const suspended = registry.reportOutage("o1", { missedRounds: 3, currentRound: 10 });
  assert.equal(suspended.status, "suspended");
  assert.equal(suspended.reasonCode, PARTICIPANT_CODES.outageSuspended);
  assert.equal(registry.reportOutage("o1", { missedRounds: 9, currentRound: 11 }).suspendedAtRound, 10);
  assert.throws(() => registry.recover("o1", { currentRound: 11 }), code(PARTICIPANT_CODES.outageRecoveryPending));
  assert.throws(() => registry.readmit("o1", { currentRound: 11 }), code(PARTICIPANT_CODES.outageRecoveryPending));
  const recovered = registry.recover("o1", { currentRound: 12 });
  assert.equal(recovered.status, "active");
  assert.equal(recovered.lastRecoveredRound, 12);
  assert.deepEqual(registry.recover("o1", { currentRound: 12 }), recovered);
});

test("P21: same committed state gives the same assignment on two nodes and uses Piece 20 randomness", () => {
  const participants = [
    dummyParticipant("v1", "op-v1", NETWORK_ROLES.VALIDATOR),
    dummyParticipant("v2", "op-v2", NETWORK_ROLES.VALIDATOR),
    dummyParticipant("a1", "op-a1", NETWORK_ROLES.ANCHOR, ANCHOR_TRUST_TIERS.INDEPENDENT_OPERATOR),
    dummyParticipant("a2", "op-a2", NETWORK_ROLES.ANCHOR, ANCHOR_TRUST_TIERS.INDEPENDENT_OPERATOR),
  ];
  const parent = { height: 0, hash: "0".repeat(64) };
  const args = {
    chainId: CHAIN, genesisHash: GENESIS, height: 1, round: 0, parent, participants,
    validatorSlots: 1, anchorSlots: 1,
  };
  const first = assignVerificationDuties(args);
  const second = assignVerificationDuties(args);
  assert.equal(first.assignmentDigest, second.assignmentDigest);
  assert.equal(first.seed, second.seed);
  assert.deepEqual(first.assignments, second.assignments);
  assert.equal(first.randomness.domain, ELECTION_RANDOMNESS_DOMAIN);
  assert.equal(first.randomnessDomain, ELECTION_RANDOMNESS_DOMAIN);
  const direct = deriveElectionRandomness({
    chainId: CHAIN, genesisHash: GENESIS, height: 1, round: 0, parent,
    candidateSetCommitment: first.rosterCommitment,
  });
  assert.equal(first.seed, direct.seed);
  const verified = verifyVerificationAssignment(first, args);
  assert.equal(verified.assignmentDigest, first.assignmentDigest);
});

test("P21: assignment randomness is never reused across rounds and old assignments cannot replay", () => {
  const participants = [
    dummyParticipant("v1", "op-v1", NETWORK_ROLES.VALIDATOR),
    dummyParticipant("v2", "op-v2", NETWORK_ROLES.VALIDATOR),
    dummyParticipant("a1", "op-a1", NETWORK_ROLES.ANCHOR, ANCHOR_TRUST_TIERS.INDEPENDENT_OPERATOR),
  ];
  const parent = { height: 0, hash: "0".repeat(64) };
  const first = assignVerificationDuties({
    chainId: CHAIN, genesisHash: GENESIS, height: 1, round: 0, parent, participants, validatorSlots: 1, anchorSlots: 1,
  });
  const nextRound = assignVerificationDuties({
    chainId: CHAIN, genesisHash: GENESIS, height: 1, round: 1, parent, participants, validatorSlots: 1, anchorSlots: 1,
  });
  assert.notEqual(first.seed, nextRound.seed);
  assert.notEqual(first.assignmentDigest, nextRound.assignmentDigest);
  assert.throws(() => verifyVerificationAssignment(first, {
    chainId: CHAIN, genesisHash: GENESIS, height: 1, round: 1, parent, participants, validatorSlots: 1, anchorSlots: 1,
  }), code(ASSIGNMENT_CODES.roundMismatch));
  const tampered = { ...first, assignments: first.assignments.map((entry, i) => i === 0 ? { ...entry, participantId: "evil" } : entry) };
  assert.throws(() => verifyVerificationAssignment(tampered, {
    chainId: CHAIN, genesisHash: GENESIS, height: 1, round: 0, parent, participants, validatorSlots: 1, anchorSlots: 1,
  }), code(ASSIGNMENT_CODES.digestMismatch));
});

test("P21: verification duties stay fair over a window with committed history", () => {
  const validators = [
    dummyParticipant("v1", "op-v1", NETWORK_ROLES.VALIDATOR),
    dummyParticipant("v2", "op-v2", NETWORK_ROLES.VALIDATOR),
    dummyParticipant("v3", "op-v3", NETWORK_ROLES.VALIDATOR),
  ];
  let history = {};
  for (let i = 0; i < 30; i += 1) {
    const assignment = assignVerificationDuties({
      chainId: CHAIN,
      genesisHash: GENESIS,
      height: i + 1,
      round: 0,
      parent: { height: i, hash: createHash("sha256").update(`parent-${i}`).digest("hex") },
      participants: validators,
      history,
      validatorSlots: 1,
      anchorSlots: 0,
    });
    history = assignment.historyAfter;
  }
  const counts = ["v1", "v2", "v3"].map((id) => history[id] ?? 0);
  assert.equal(counts.reduce((a, b) => a + b, 0), 30);
  assert.ok(Math.max(...counts) - Math.min(...counts) <= 1, `unfair counts: ${counts.join(",")}`);
});

test("P21: down participant is recorded, not silently substituted or double-counted", () => {
  const active = dummyParticipant("v1", "op-v1", NETWORK_ROLES.VALIDATOR);
  const suspended = {
    ...dummyParticipant("v2", "op-v2", NETWORK_ROLES.VALIDATOR),
    status: "suspended",
    reasonCode: PARTICIPANT_CODES.outageSuspended,
  };
  const parent = { height: 0, hash: "0".repeat(64) };
  const base = {
    chainId: CHAIN, genesisHash: GENESIS, height: 1, round: 0, parent,
    participants: [active, suspended], validatorSlots: 1, anchorSlots: 0,
  };
  const assignment = assignVerificationDuties(base);
  assert.equal(assignment.assignments.length, 1);
  assert.equal(assignment.assignments[0].participantId, "v1");
  assert.ok(assignment.excluded.some((entry) => entry.participantId === "v2" &&
    entry.reasonCode === ASSIGNMENT_CODES.inactiveParticipant));
  assert.throws(() => assignVerificationDuties({ ...base, validatorSlots: 2 }),
    code(ASSIGNMENT_CODES.insufficientEligible));

  const sameOperator = [
    dummyParticipant("v3", "op-flood", NETWORK_ROLES.VALIDATOR),
    dummyParticipant("v4", "op-flood", NETWORK_ROLES.VALIDATOR),
  ];
  assert.throws(() => assignVerificationDuties({
    ...base, participants: sameOperator, validatorSlots: 2, anchorSlots: 0,
  }), code(ASSIGNMENT_CODES.operatorCap));
});

test("P21: higher-risk anchor tiers cannot fill quorum or anchor verification duty", () => {
  const anchors = [
    dummyParticipant("a1", "op-a1", NETWORK_ROLES.ANCHOR, ANCHOR_TRUST_TIERS.INDEPENDENT_OPERATOR),
    dummyParticipant("a2", "op-a2", NETWORK_ROLES.ANCHOR, ANCHOR_TRUST_TIERS.INDEPENDENT_OPERATOR),
    dummyParticipant("a3", "op-a3", NETWORK_ROLES.ANCHOR, ANCHOR_TRUST_TIERS.SHARED_HOSTING_OPERATOR),
    dummyParticipant("a4", "op-a4", NETWORK_ROLES.ANCHOR, ANCHOR_TRUST_TIERS.SELF_HOSTED_SINGLE_MACHINE),
  ];
  const quorum = selectAnchorQuorum({ anchors, threshold: 2 });
  assert.deepEqual(quorum.map((a) => a.participantId), ["a1", "a2"]);
  assert.throws(() => selectAnchorQuorum({ anchors, threshold: 3 }), code(ASSIGNMENT_CODES.tierNotQuorum));
  const sharedOnly = anchors.filter((a) => a.trustTier !== ANCHOR_TRUST_TIERS.INDEPENDENT_OPERATOR);
  assert.throws(() => selectAnchorQuorum({ anchors: sharedOnly, threshold: 1 }), code(ASSIGNMENT_CODES.tierNotQuorum));
  assert.throws(() => selectAnchorQuorum({
    anchors: [
      dummyParticipant("a5", "op-dup", NETWORK_ROLES.ANCHOR, ANCHOR_TRUST_TIERS.INDEPENDENT_OPERATOR),
      dummyParticipant("a6", "op-dup", NETWORK_ROLES.ANCHOR, ANCHOR_TRUST_TIERS.INDEPENDENT_OPERATOR),
    ],
    threshold: 1,
  }), code(ASSIGNMENT_CODES.operatorDuplicate));
  assert.throws(() => assignVerificationDuties({
    chainId: CHAIN,
    genesisHash: GENESIS,
    height: 1,
    round: 0,
    parent: { height: 0, hash: "0".repeat(64) },
    participants: sharedOnly,
    validatorSlots: 0,
    anchorSlots: 1,
  }), code(ASSIGNMENT_CODES.tierNotQuorum));
});

test("P21: producer/validator/anchor conflict of interest is refused", () => {
  const parent = { height: 0, hash: "0".repeat(64) };
  assert.throws(() => assignVerificationDuties({
    chainId: CHAIN, genesisHash: GENESIS, height: 1, round: 0, parent,
    participants: [
      dummyParticipant("v1", "op-producer", NETWORK_ROLES.VALIDATOR),
      dummyParticipant("a1", "op-anchor", NETWORK_ROLES.ANCHOR, ANCHOR_TRUST_TIERS.INDEPENDENT_OPERATOR),
    ],
    validatorSlots: 1,
    anchorSlots: 1,
    producerOperatorId: "op-producer",
  }), code(ASSIGNMENT_CODES.conflict));
  assert.throws(() => assignVerificationDuties({
    chainId: CHAIN, genesisHash: GENESIS, height: 1, round: 0, parent,
    participants: [
      dummyParticipant("v1", "op-validator", NETWORK_ROLES.VALIDATOR),
      dummyParticipant("a1", "op-segment", NETWORK_ROLES.ANCHOR, ANCHOR_TRUST_TIERS.INDEPENDENT_OPERATOR),
    ],
    validatorSlots: 0,
    anchorSlots: 1,
    segmentOwnerOperatorId: "op-segment",
  }), code(ASSIGNMENT_CODES.conflict));
  assert.throws(() => assertConflictFreeDuties([
    { operatorId: "same", role: NETWORK_ROLES.PRODUCER, height: 1, round: 0 },
    { operatorId: "same", role: NETWORK_ROLES.VALIDATOR, height: 1, round: 0 },
  ]), code(ROLE_MODEL_CODES.conflictProducerValidator));
  assert.throws(() => assertConflictFreeDuties([
    { operatorId: "same", role: NETWORK_ROLES.PRODUCER, height: 1, round: 0 },
    { operatorId: "same", role: NETWORK_ROLES.ANCHOR, height: 1, round: 0 },
  ]), code(ROLE_MODEL_CODES.conflictProducerAnchor));
  assert.throws(() => assertConflictFreeDuties([
    { operatorId: "same", role: NETWORK_ROLES.ANCHOR, height: 1, round: 0, segmentOwnerOperatorId: "same" },
  ]), code(ROLE_MODEL_CODES.conflictSelfAttestation));
  assert.equal(assertNoDutyConflict([
    { operatorId: "producer-op", role: NETWORK_ROLES.PRODUCER, height: 1, round: 0 },
    { operatorId: "validator-op", role: NETWORK_ROLES.VALIDATOR, height: 1, round: 0 },
  ]), true);
  const clean = assignVerificationDuties({
    chainId: CHAIN, genesisHash: GENESIS, height: 1, round: 0, parent,
    participants: [
      dummyParticipant("v1", "op-validator", NETWORK_ROLES.VALIDATOR),
      dummyParticipant("a1", "op-anchor", NETWORK_ROLES.ANCHOR, ANCHOR_TRUST_TIERS.INDEPENDENT_OPERATOR),
    ],
    validatorSlots: 1,
    anchorSlots: 1,
    producerOperatorId: "op-producer",
    segmentOwnerOperatorId: "op-producer",
  });
  assert.ok(clean.assignments.every((entry) => entry.operatorId !== "op-producer"));
});
