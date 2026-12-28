// PIECE 20: deterministic randomness and participant selection for hybrid PoW + PoS elections.
//
// This module is intentionally opt-in. The legacy proposerFor(...) rule remains the
// default and is unchanged. The new rule is selected only by electionRule:
// "hybrid-pow-pos-v1", which must be validated before Genesis or storage work.
//
// Randomness construction (all fields are UTF-8 strings joined by '|'):
//   "SNN-HYBRID-ELECTION-RANDOMNESS-v1" | chainId | genesisHash | height | round |
//     parentHeight | parentHash | candidateSetCommitment
// seed = SHA-256(input)
//
// The parent block is the committed chain data for (height - 1). The candidate set
// commitment is derived from the committed state and Genesis validator roster, never
// from a peer-supplied list. A missing or mismatched parent/candidate set refuses
// election with a stable code.
//
// Authority: this module is the single live randomness/election source for the
// opt-in hybrid-pow-pos-v1 rule. node/verified-committee-randomness.js is an
// unwired ECVRF verification helper for a future VRF-gated rule and is not
// imported here; it does not supply a second silent source for this rule.
import { createHash } from "node:crypto";
import { capWeights, sumOf } from "./weights.js";

const HASH_64 = /^[0-9a-f]{64}$/;
const DECIMAL = /^(0|[1-9][0-9]*)$/;
const MAX_PARTICIPANTS = 100_000;

export const ELECTION_RULES = Object.freeze({
  LEGACY: "legacy",
  HYBRID_POW_POS_V1: "hybrid-pow-pos-v1",
});

export const ELECTION_RANDOMNESS_DOMAIN = "SNN-HYBRID-ELECTION-RANDOMNESS-v1";
export const ELECTION_CANDIDATE_DOMAIN = "SNN-HYBRID-CANDIDATE-SET-v1";
export const ELECTION_DRAW_DOMAIN = "SNN-HYBRID-ELECTION-DRAW-v1";

export const ELECTION_CODES = Object.freeze({
  configInvalid: "ELECTION_CONFIG_INVALID",
  ruleDisabled: "ELECTION_RULE_DISABLED",
  candidateInvalid: "ELECTION_CANDIDATE_SET_INVALID",
  candidateMismatch: "ELECTION_CANDIDATE_SET_MISMATCH",
  noParticipants: "ELECTION_NO_PARTICIPANTS",
  randomnessUnavailable: "ELECTION_RANDOMNESS_UNAVAILABLE",
  randomnessMismatch: "ELECTION_RANDOMNESS_MISMATCH",
  validatorNotElected: "ELECTION_VALIDATOR_NOT_ELECTED",
  producerNotElected: "ELECTION_PRODUCER_NOT_ELECTED",
  roundRebind: "ELECTION_ROUND_REBIND",
  roundMismatch: "ELECTION_ROUND_MISMATCH",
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
    return "{" + Object.keys(value).sort().map((key) => JSON.stringify(key) + ":" + canonical(value[key])).join(",") + "}";
  }
  return JSON.stringify(value);
}

function isSafeCount(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= MAX_PARTICIPANTS;
}

export function normalizeElectionOptions(options = {}) {
  if (options === null || typeof options !== "object" || Array.isArray(options)) fail(ELECTION_CODES.configInvalid);
  const electionRule = options.electionRule ?? ELECTION_RULES.LEGACY;
  const electionMinimumStake = options.electionMinimumStake ?? "1";
  const electionValidatorCount = options.electionValidatorCount ?? 0;
  if (electionRule !== ELECTION_RULES.LEGACY && electionRule !== ELECTION_RULES.HYBRID_POW_POS_V1) {
    fail(ELECTION_CODES.configInvalid);
  }
  const stake = typeof electionMinimumStake === "bigint" ? electionMinimumStake.toString() : electionMinimumStake;
  if (typeof stake !== "string" || !DECIMAL.test(stake) || BigInt(stake) < 1n) {
    fail(ELECTION_CODES.configInvalid);
  }
  if (!isSafeCount(electionValidatorCount)) fail(ELECTION_CODES.configInvalid);
  return Object.freeze({
    electionRule,
    electionMinimumStake: stake,
    electionValidatorCount,
  });
}

function validateParent(parent, height) {
  if (parent === null || parent === undefined || typeof parent !== "object" ||
      typeof parent.hash !== "string" || !HASH_64.test(parent.hash) ||
      !Number.isSafeInteger(parent.height) || parent.height < 0) {
    fail(ELECTION_CODES.randomnessUnavailable);
  }
  if (parent.height !== height - 1) fail(ELECTION_CODES.randomnessMismatch);
}

function validateRoundScope({ chainId, genesisHash, height, round }) {
  if (typeof chainId !== "string" || chainId.length === 0 || typeof genesisHash !== "string" ||
      !HASH_64.test(genesisHash) || !Number.isSafeInteger(height) || height < 1 ||
      !Number.isSafeInteger(round) || round < 0) {
    fail(ELECTION_CODES.randomnessUnavailable);
  }
}

function normalizeBans(bannedValidators) {
  if (bannedValidators === undefined || bannedValidators === null) return new Set();
  if (bannedValidators instanceof Set) return new Set([...bannedValidators]);
  if (!Array.isArray(bannedValidators)) fail(ELECTION_CODES.candidateInvalid);
  const out = new Set();
  for (const key of bannedValidators) {
    if (typeof key !== "string" || !HASH_64.test(key)) fail(ELECTION_CODES.candidateInvalid);
    out.add(key);
  }
  return out;
}

function candidateRecord({ chainId, genesisHash, height, parentHash, candidates }) {
  return {
    version: 1,
    domain: ELECTION_CANDIDATE_DOMAIN,
    chainId,
    genesisHash,
    height,
    parentHash,
    candidates,
  };
}

// Build the participant set from committed state and Genesis validator rules. The
// candidate list is never accepted from a peer. Evidence-flagged (jailed) validators,
// locally verified pending-evidence validators and banned validators are excluded.
// Existing minimum stake and weight-cap rules remain in force.
export function buildCandidateSet({
  chainId, genesis, genesisHash, state, bannedValidators = [], height, parentHash, minimumStake = "1",
}) {
  validateRoundScope({ chainId, genesisHash, height, round: 0 });
  const stakeFloor = typeof minimumStake === "bigint" ? minimumStake.toString() : minimumStake;
  if (typeof stakeFloor !== "string" || !DECIMAL.test(stakeFloor) || BigInt(stakeFloor) < 1n) {
    fail(ELECTION_CODES.configInvalid);
  }
  if (parentHash !== undefined && (typeof parentHash !== "string" || !HASH_64.test(parentHash))) {
    fail(ELECTION_CODES.randomnessUnavailable);
  }
  if (!genesis || !state || !(state.stakes instanceof Map) || !(state.jailed instanceof Set) ||
      !Number.isSafeInteger(genesis.maxShareBps) || genesis.maxShareBps < 1 || genesis.maxShareBps > 10_000) {
    fail(ELECTION_CODES.candidateInvalid);
  }
  const banned = normalizeBans(bannedValidators);
  const floor = BigInt(stakeFloor);
  const active = new Map();
  for (const [publicKey, stake] of state.stakes) {
    if (typeof publicKey !== "string" || !HASH_64.test(publicKey) || typeof stake !== "bigint" || stake <= 0n) {
      fail(ELECTION_CODES.candidateInvalid);
    }
    if (state.jailed.has(publicKey) || banned.has(publicKey) || stake < floor) continue;
    active.set(publicKey, stake);
  }
  if (active.size === 0) fail(ELECTION_CODES.noParticipants);
  if (BigInt(active.size) * BigInt(genesis.maxShareBps) < 10_000n) {
    fail(ELECTION_CODES.candidateInvalid);
  }
  let weights;
  try {
    weights = capWeights(active, BigInt(genesis.maxShareBps));
  } catch {
    fail(ELECTION_CODES.candidateInvalid);
  }
  const candidates = [...weights.keys()].sort().map((publicKey) => Object.freeze({
    publicKey,
    stake: state.stakes.get(publicKey).toString(),
    weight: weights.get(publicKey).toString(),
  }));
  const record = candidateRecord({
    chainId, genesisHash, height, parentHash: parentHash ?? null, candidates,
  });
  const commitment = digest(canonical(record));
  return Object.freeze({
    ...record,
    candidates: Object.freeze(candidates),
    totalWeight: sumOf(weights).toString(),
    candidateSetCommitment: commitment,
  });
}

// Verify a supplied candidate set against the locally recomputed committed state.
// A peer cannot substitute a different list: any change causes a stable refusal.
export function verifyCandidateSet(supplied, expected) {
  if (supplied === null || typeof supplied !== "object" || Array.isArray(supplied) ||
      typeof supplied.candidateSetCommitment !== "string" || !HASH_64.test(supplied.candidateSetCommitment) ||
      !Array.isArray(supplied.candidates)) {
    fail(ELECTION_CODES.candidateInvalid);
  }
  if (expected === null || typeof expected !== "object" || Array.isArray(expected) ||
      typeof expected.candidateSetCommitment !== "string" || !HASH_64.test(expected.candidateSetCommitment)) {
    fail(ELECTION_CODES.candidateInvalid);
  }
  const suppliedRecord = candidateRecord({
    chainId: supplied.chainId,
    genesisHash: supplied.genesisHash,
    height: supplied.height,
    parentHash: supplied.parentHash ?? null,
    candidates: supplied.candidates,
  });
  if (digest(canonical(suppliedRecord)) !== supplied.candidateSetCommitment) {
    fail(ELECTION_CODES.candidateMismatch);
  }
  if (supplied.candidateSetCommitment !== expected.candidateSetCommitment ||
      canonical(suppliedRecord) !== canonical(candidateRecord({
        chainId: expected.chainId,
        genesisHash: expected.genesisHash,
        height: expected.height,
        parentHash: expected.parentHash ?? null,
        candidates: expected.candidates,
      }))) {
    fail(ELECTION_CODES.candidateMismatch);
  }
  return expected;
}

// Derive the deterministic, leader-independent seed for one round from committed
// chain data. A caller cannot derive a future round before its parent is committed.
export function deriveElectionRandomness({
  chainId, genesisHash, height, round, parent, candidateSetCommitment,
}) {
  validateRoundScope({ chainId, genesisHash, height, round });
  if (typeof candidateSetCommitment !== "string" || !HASH_64.test(candidateSetCommitment)) {
    fail(ELECTION_CODES.randomnessUnavailable);
  }
  validateParent(parent, height);
  const input = [
    ELECTION_RANDOMNESS_DOMAIN,
    chainId,
    genesisHash,
    String(height),
    String(round),
    String(parent.height),
    parent.hash,
    candidateSetCommitment,
  ].join("|");
  const seed = digest(input);
  return Object.freeze({
    version: 1,
    domain: ELECTION_RANDOMNESS_DOMAIN,
    chainId,
    genesisHash,
    height,
    round,
    parentHeight: parent.height,
    parentHash: parent.hash,
    candidateSetCommitment,
    input,
    seed,
  });
}

export function verifyElectionRandomness(expected, actual) {
  if (expected === null || typeof expected !== "object" || actual === null || typeof actual !== "object" ||
      typeof expected.seed !== "string" || !HASH_64.test(expected.seed)) {
    fail(ELECTION_CODES.randomnessUnavailable);
  }
  const fields = [
    "chainId", "genesisHash", "height", "round", "parentHeight", "parentHash",
    "candidateSetCommitment", "seed",
  ];
  for (const field of fields) {
    if (actual[field] !== expected[field]) fail(ELECTION_CODES.randomnessMismatch);
  }
  return expected;
}

function weightedDraw(weights, seed, position) {
  const ids = [...weights.keys()].sort();
  const total = sumOf(weights);
  if (total <= 0n) fail(ELECTION_CODES.noParticipants);
  let target = BigInt("0x" + digest(`${ELECTION_DRAW_DOMAIN}|${seed}|${position}`)) % total;
  for (const id of ids) {
    const weight = weights.get(id);
    if (target < weight) return id;
    target -= weight;
  }
  return ids[ids.length - 1];
}

// Elect one producer and the validator roster for a round from the committed candidate
// set. validatorCount = 0 means the full eligible candidate set is the validator roster;
// a positive value elects a deterministic weighted subset. Draws use the fixed round
// seed only, so a withheld message cannot create a second result for the same round.
export function electRound({
  chainId, genesisHash, height, round, parent, genesis, state,
  bannedValidators = [], minimumStake = "1", validatorCount = 0, rule = ELECTION_RULES.HYBRID_POW_POS_V1,
}) {
  if (rule === ELECTION_RULES.LEGACY) fail(ELECTION_CODES.ruleDisabled);
  if (rule !== ELECTION_RULES.HYBRID_POW_POS_V1) fail(ELECTION_CODES.configInvalid);
  if (!isSafeCount(validatorCount)) fail(ELECTION_CODES.configInvalid);
  validateRoundScope({ chainId, genesisHash, height, round });
  validateParent(parent, height);
  const candidateSet = buildCandidateSet({
    chainId, genesis, genesisHash, state, bannedValidators,
    height, parentHash: parent.hash, minimumStake,
  });
  if (validatorCount > candidateSet.candidates.length) fail(ELECTION_CODES.configInvalid);
  const randomness = deriveElectionRandomness({
    chainId, genesisHash, height, round, parent,
    candidateSetCommitment: candidateSet.candidateSetCommitment,
  });
  const weights = new Map(candidateSet.candidates.map((candidate) => [candidate.publicKey, BigInt(candidate.weight)]));
  const producers = [];
  const producer = weightedDraw(new Map(weights), randomness.seed, 0);
  producers.push(producer);
  const count = validatorCount === 0 ? candidateSet.candidates.length : validatorCount;
  const validatorKeys = [];
  const drawPool = new Map(weights);
  // The elected producer is always part of the validator roster for its round.
  validatorKeys.push(producer);
  drawPool.delete(producer);
  for (let position = 0; validatorKeys.length < count; position++) {
    if (drawPool.size === 0) fail(ELECTION_CODES.noParticipants);
    const selected = weightedDraw(drawPool, randomness.seed, 1000 + position);
    validatorKeys.push(selected);
    drawPool.delete(selected);
  }
  validatorKeys.sort();
  const validatorWeights = Object.freeze(validatorKeys.map((publicKey) => Object.freeze({
    publicKey,
    weight: weights.get(publicKey).toString(),
  })));
  const electionBody = {
    version: 1,
    rule,
    chainId,
    genesisHash,
    height,
    round,
    parentHeight: parent.height,
    parentHash: parent.hash,
    candidateSetCommitment: candidateSet.candidateSetCommitment,
    seed: randomness.seed,
    producer,
    validators: validatorKeys,
    validatorWeights,
  };
  const electionDigest = digest(canonical(electionBody));
  return Object.freeze({
    ...electionBody,
    producers: Object.freeze(producers),
    candidateSet,
    randomness,
    electionDigest,
  });
}

export function assertElectedProducer(election, publicKey) {
  if (!election || election.producer !== publicKey) fail(ELECTION_CODES.producerNotElected);
  return true;
}

export function assertElectedValidator(election, publicKey) {
  if (!election || !Array.isArray(election.validators) || !election.validators.includes(publicKey)) {
    fail(ELECTION_CODES.validatorNotElected);
  }
  return true;
}

// Recompute an election from committed inputs and compare its digest. This is the
// receiver-side check: no peer-supplied election result is trusted on its own.
export function verifyElection(election, inputs) {
  if (election === null || typeof election !== "object" ||
      typeof election.electionDigest !== "string" || !HASH_64.test(election.electionDigest)) {
    fail(ELECTION_CODES.roundMismatch);
  }
  const body = {
    version: election.version,
    rule: election.rule,
    chainId: election.chainId,
    genesisHash: election.genesisHash,
    height: election.height,
    round: election.round,
    parentHeight: election.parentHeight,
    parentHash: election.parentHash,
    candidateSetCommitment: election.candidateSetCommitment,
    seed: election.seed,
    producer: election.producer,
    validators: election.validators,
    validatorWeights: election.validatorWeights,
  };
  if (digest(canonical(body)) !== election.electionDigest) fail(ELECTION_CODES.roundMismatch);
  const expected = electRound({ ...inputs, rule: election.rule });
  if (expected.electionDigest !== election.electionDigest) fail(ELECTION_CODES.roundMismatch);
  return expected;
}

// Bounded per-round attempt ledger. The same round can bind only one election. A
// restart can restore the snapshot and reproduce the same election from chain data;
// a second, different attempt for the same (chain, height, round) is refused.
export class ElectionRoundGuard {
  #attempts = new Map();
  #key(chainId, height, round) {
    return `${chainId}|${height}|${round}`;
  }
  restore(entries = []) {
    if (!Array.isArray(entries) || entries.length > MAX_PARTICIPANTS) fail(ELECTION_CODES.candidateInvalid);
    this.#attempts.clear();
    for (const entry of entries) {
      if (!entry || typeof entry !== "object" || typeof entry.chainId !== "string" ||
          !Number.isSafeInteger(entry.height) || entry.height < 1 ||
          !Number.isSafeInteger(entry.round) || entry.round < 0 ||
          typeof entry.electionDigest !== "string" || !HASH_64.test(entry.electionDigest)) {
        fail(ELECTION_CODES.candidateInvalid);
      }
      const key = this.#key(entry.chainId, entry.height, entry.round);
      if (this.#attempts.has(key)) fail(ELECTION_CODES.roundRebind);
      this.#attempts.set(key, entry.electionDigest);
    }
    return this;
  }
  snapshot() {
    return [...this.#attempts.entries()].map(([key, electionDigest]) => {
      const [chainId, height, round] = key.split("|");
      return { chainId, height: Number(height), round: Number(round), electionDigest };
    });
  }
  bind(election) {
    if (!election || typeof election !== "object" || typeof election.electionDigest !== "string" ||
        !HASH_64.test(election.electionDigest) || typeof election.chainId !== "string" ||
        !Number.isSafeInteger(election.height) || !Number.isSafeInteger(election.round)) {
      fail(ELECTION_CODES.roundMismatch);
    }
    const key = this.#key(election.chainId, election.height, election.round);
    const existing = this.#attempts.get(key);
    if (existing !== undefined) {
      if (existing !== election.electionDigest) fail(ELECTION_CODES.roundRebind);
      return election;
    }
    this.#attempts.set(key, election.electionDigest);
    return election;
  }
  digestFor(chainId, height, round) {
    return this.#attempts.get(this.#key(chainId, height, round)) ?? null;
  }
}
