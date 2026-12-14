// Deterministic committee-selection reference algorithm.
// Consumes a FINALIZED public randomness output and a consensus-pinned eligibility snapshot.
// It does not create randomness, prove operator independence, or integrate with consensus.
import { createHash } from "node:crypto";

const HASH = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const ZERO_HASH = "0".repeat(64);
const SPACE = 1n << 256n;
const MAX_MEMBERS = 100_000;

export class CommitteeSelectionError extends Error {
  constructor(code) {
    super(code);
    this.name = "CommitteeSelectionError";
    this.code = code;
  }
}

function fail(code) {
  throw new CommitteeSelectionError(code);
}

function hashHex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function randomBelow({ seed, snapshotHash, domain, drawIndex, upperBound }) {
  if (upperBound <= 0n) fail("COMMITTEE_SELECTION_BOUND_INVALID");
  const limit = SPACE - (SPACE % upperBound);
  for (let attempt = 0; attempt < 1_000_000; attempt += 1) {
    const digest = hashHex([
      "SNN-COMMITTEE-SELECTION-V1",
      snapshotHash,
      seed,
      domain,
      String(drawIndex),
      String(attempt),
    ].join("|"));
    const value = BigInt("0x" + digest);
    if (value < limit) return value % upperBound;
  }
  fail("COMMITTEE_SELECTION_REJECTION_LIMIT");
}

function validateInput({ members, randomness, snapshotHash, committeeSize }) {
  if (!Array.isArray(members) || members.length === 0 ||
      members.length > MAX_MEMBERS ||
      !HASH.test(randomness ?? "") ||
      !HASH.test(snapshotHash ?? "") ||
      !Number.isSafeInteger(committeeSize) || committeeSize < 1) {
    fail("COMMITTEE_SELECTION_INPUT_INVALID");
  }

  const ids = new Set();
  const normalized = [];
  for (const member of members) {
    if (!member || typeof member !== "object" || Array.isArray(member) ||
        (Object.getPrototypeOf(member) !== Object.prototype && Object.getPrototypeOf(member) !== null)) {
      fail("COMMITTEE_SELECTION_MEMBER_INVALID");
    }
    const descriptors = Object.getOwnPropertyDescriptors(member);
    const ownKeys = Reflect.ownKeys(member);
    if (ownKeys.length !== 2 ||
        ownKeys.some((key) => typeof key !== "string" ||
          !["operatorGroupCommitment", "validatorId"].includes(key)) ||
        ["operatorGroupCommitment", "validatorId"].some((key) =>
          !descriptors[key] || !descriptors[key].enumerable ||
          !Object.hasOwn(descriptors[key], "value")) ||
        !ID.test(member.validatorId ?? "") ||
        !HASH.test(member.operatorGroupCommitment ?? "") ||
        member.operatorGroupCommitment === ZERO_HASH ||
        ids.has(member.validatorId)) {
      fail("COMMITTEE_SELECTION_MEMBER_INVALID");
    }
    ids.add(member.validatorId);
    normalized.push(Object.freeze({
      validatorId: member.validatorId,
      operatorGroupCommitment: member.operatorGroupCommitment,
    }));
  }

  const compareAscii = (left, right) => left < right ? -1 : left > right ? 1 : 0;
  normalized.sort((a, b) =>
    compareAscii(a.operatorGroupCommitment, b.operatorGroupCommitment) ||
    compareAscii(a.validatorId, b.validatorId));

  const groups = new Map();
  for (const member of normalized) {
    const group = groups.get(member.operatorGroupCommitment) ?? [];
    group.push(member);
    groups.set(member.operatorGroupCommitment, group);
  }
  if (committeeSize > groups.size) {
    fail("COMMITTEE_SELECTION_INSUFFICIENT_INDEPENDENT_GROUPS");
  }
  return [...groups.entries()].map(([operatorGroupCommitment, groupMembers]) => ({
    operatorGroupCommitment,
    members: groupMembers,
  }));
}

/**
 * Selects one validator from each selected, consensus-verified operator group.
 * Uses SHA-256 rejection sampling to avoid modulo bias.
 *
 * Security boundary:
 * - randomness must be a finalized, bias-resistant beacon output.
 * - snapshotHash must identify a finalized consensus-committed eligibility snapshot.
 * - operatorGroupCommitment must have independently verified Sybil-resistance evidence.
 * - This is a reference helper only; it must not authorize signatures or change quorum.
 */
export function selectValidatorCommittee({
  members,
  randomness,
  snapshotHash,
  committeeSize,
}) {
  const groups = validateInput({ members, randomness, snapshotHash, committeeSize });
  const pool = groups.slice();
  const selected = [];

  for (let draw = 0; draw < committeeSize; draw += 1) {
    const groupIndex = Number(randomBelow({
      seed: randomness,
      snapshotHash,
      domain: "operator-group",
      drawIndex: draw,
      upperBound: BigInt(pool.length),
    }));
    const [group] = pool.splice(groupIndex, 1);
    const memberIndex = Number(randomBelow({
      seed: randomness,
      snapshotHash,
      domain: "validator-within-group:" + group.operatorGroupCommitment,
      drawIndex: draw,
      upperBound: BigInt(group.members.length),
    }));
    selected.push(Object.freeze(group.members[memberIndex]));
  }

  const transcript = hashHex([
    "SNN-COMMITTEE-TRANSCRIPT-V1",
    snapshotHash,
    randomness,
    String(committeeSize),
    ...selected.map((item) => item.validatorId + ":" + item.operatorGroupCommitment),
  ].join("|"));

  return Object.freeze({
    version: 1,
    snapshotHash,
    randomness,
    committeeSize,
    selected: Object.freeze(selected),
    transcript,
  });
}
