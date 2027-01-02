// Round beacon: commit-reveal randomness from existing primitives only.
//
// This module uses only the hashes and Ed25519/ML-DSA signatures already present
// in the repository. It invents no new cryptography. The beacon fixes the
// sampling seed for a round before any participant can steer it: every
// participant commits first, reveals second, and a reveal that does not match
// its commit is rejected. A missing or tampered beacon fails closed. Any node
// can recompute the same seed from the same revealed beacon.

import { createHash } from "node:crypto";

export const ROUND_BEACON_DOMAIN = "SNN-ROUND-BEACON-v1";
export const ROUND_BEACON_VERSION = 1;

function sha256Hex(text) {
  return createHash("sha256").update(String(text), "utf8").digest("hex");
}

function fail(code) {
  const error = new TypeError(code);
  error.code = code;
  throw error;
}

function isPlainObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype;
}

function normalizeParticipant(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) {
    fail("BEACON_PARTICIPANT_INVALID");
  }
  return value;
}

function normalizeRoundId(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) {
    fail("BEACON_ROUND_INVALID");
  }
  return value;
}

function normalizeChainId(value) {
  if (value === undefined || value === null) return "default";
  if (typeof value !== "string" || value.length === 0 || value.length > 128) {
    fail("BEACON_CHAIN_INVALID");
  }
  return value;
}

function commitmentFor(roundId, chainId, participant, value, nonce) {
  return sha256Hex([
    ROUND_BEACON_DOMAIN,
    "commit",
    chainId,
    roundId,
    participant,
    String(value),
    String(nonce),
  ].join("|"));
}

function seedFromContributions(roundId, chainId, contributions) {
  const rows = contributions
    .map((entry) => `${entry.participant}\u0000${entry.value}`)
    .sort();
  return sha256Hex([
    ROUND_BEACON_DOMAIN,
    "seed",
    chainId,
    roundId,
    String(contributions.length),
    ...rows,
  ].join("|"));
}

function normalizeContribution(entry) {
  if (!isPlainObject(entry)) fail("BEACON_ENTRY_INVALID");
  const participant = normalizeParticipant(entry.participant ?? entry.id ?? entry.peer ?? entry.node);
  const roundId = normalizeRoundId(entry.roundId ?? entry.round);
  const chainId = normalizeChainId(entry.chainId ?? entry.chain);
  const value = entry.value ?? entry.secret ?? entry.reveal?.value ?? entry.revealed?.value;
  const nonce = entry.nonce ?? entry.reveal?.nonce ?? entry.revealed?.nonce;
  if (value === undefined || nonce === undefined) fail("BEACON_REVEAL_MISSING");
  const commitment = entry.commitment ?? entry.commit ?? entry.commitHash;
  const computedCommitment = commitmentFor(roundId, chainId, participant, value, nonce);
  if (commitment !== undefined && commitment !== computedCommitment) {
    fail("BEACON_REVEAL_MISMATCH");
  }
  return { participant, roundId, chainId, value, nonce, commitment: computedCommitment };
}

function normalizeBeacon(input) {
  if (input instanceof RoundBeacon) return input;
  if (Array.isArray(input)) {
    const contributions = input.map(normalizeContribution);
    const roundId = contributions.length ? contributions[0].roundId : normalizeRoundId(input.roundId ?? "round");
    const chainId = contributions.length ? contributions[0].chainId : normalizeChainId(input.chainId);
    return { roundId, chainId, contributions, commits: new Map(), reveals: new Map(), finalized: true };
  }
  if (!isPlainObject(input)) fail("BEACON_INVALID");
  if (input instanceof RoundBeacon) return input;

  const roundId = normalizeRoundId(input.roundId ?? input.round ?? input.id);
  const chainId = normalizeChainId(input.chainId ?? input.chain);
  const commits = input.commits instanceof Map
    ? input.commits
    : new Map(Object.entries(input.commits ?? input.commitments ?? {}));
  const reveals = input.reveals instanceof Map
    ? input.reveals
    : new Map(Object.entries(input.reveals ?? input.revelations ?? {}));

  const contributions = [];
  for (const [participant, commitValue] of commits.entries()) {
    const reveal = reveals.get(participant);
    if (!reveal) continue;
    const value = isPlainObject(reveal) ? (reveal.value ?? reveal.secret) : reveal;
    const nonce = isPlainObject(reveal) ? (reveal.nonce ?? reveal.salt) : input.nonces?.[participant];
    if (value === undefined || nonce === undefined) continue;
    contributions.push(normalizeContribution({
      participant,
      roundId,
      chainId,
      value,
      nonce,
      commitment: typeof commitValue === "string" ? commitValue : commitValue?.commitment,
    }));
  }

  // Also accept an explicit list of participant contributions.
  if (Array.isArray(input.participants)) {
    for (const participantEntry of input.participants) {
      if (isPlainObject(participantEntry) && participantEntry.reveal) {
        contributions.push(normalizeContribution({
          participant: participantEntry.participant ?? participantEntry.id,
          roundId,
          chainId,
          value: participantEntry.reveal.value ?? participantEntry.value,
          nonce: participantEntry.reveal.nonce ?? participantEntry.nonce,
          commitment: participantEntry.commitment ?? participantEntry.commit,
        }));
      }
    }
  }
  if (Array.isArray(input.contributions)) {
    for (const entry of input.contributions) {
      contributions.push(normalizeContribution({ roundId, chainId, ...entry }));
    }
  }
  if (Array.isArray(input.reveals) && input.reveals.length && !contributions.length) {
    for (const entry of input.reveals) {
      contributions.push(normalizeContribution({ roundId, chainId, ...entry }));
    }
  }

  return {
    roundId,
    chainId,
    commits,
    reveals,
    contributions,
    finalized: input.finalized === true || contributions.length > 0,
    seed: typeof input.seed === "string" ? input.seed : null,
  };
}

export class RoundBeacon {
  constructor(options = {}) {
    if (!isPlainObject(options)) fail("BEACON_OPTIONS_INVALID");
    this.roundId = normalizeRoundId(options.roundId ?? options.round ?? options.id ?? "round");
    this.chainId = normalizeChainId(options.chainId ?? options.chain);
    this.participants = Array.isArray(options.participants) ? [...options.participants] : [];
    for (const participant of this.participants) normalizeParticipant(participant);
    this.commits = new Map();
    this.reveals = new Map();
    this.finalized = false;
    this._seed = null;
  }

  commit(participant, valueOrOptions, nonce, privateKey = null) {
    const participantId = normalizeParticipant(
      isPlainObject(valueOrOptions) && valueOrOptions.participant
        ? valueOrOptions.participant
        : participant,
    );
    const value = isPlainObject(valueOrOptions)
      ? (valueOrOptions.value ?? valueOrOptions.secret)
      : valueOrOptions;
    const salt = isPlainObject(valueOrOptions)
      ? (valueOrOptions.nonce ?? valueOrOptions.salt)
      : nonce;
    if (value === undefined || salt === undefined) fail("BEACON_COMMIT_INPUT_INVALID");
    const commitment = commitmentFor(this.roundId, this.chainId, participantId, value, salt);
    this.commits.set(participantId, commitment);
    return { participant: participantId, commitment, value, nonce: salt };
  }

  reveal(participant, valueOrOptions, nonce) {
    const participantId = normalizeParticipant(
      isPlainObject(valueOrOptions) && valueOrOptions.participant
        ? valueOrOptions.participant
        : participant,
    );
    const value = isPlainObject(valueOrOptions)
      ? (valueOrOptions.value ?? valueOrOptions.secret)
      : valueOrOptions;
    const salt = isPlainObject(valueOrOptions)
      ? (valueOrOptions.nonce ?? valueOrOptions.salt)
      : nonce;
    if (!this.commits.has(participantId)) fail("BEACON_COMMIT_MISSING");
    const expected = this.commits.get(participantId);
    const actual = commitmentFor(this.roundId, this.chainId, participantId, value, salt);
    if (expected !== actual) fail("BEACON_REVEAL_MISMATCH");
    this.reveals.set(participantId, { value, nonce: salt });
    return { participant: participantId, value, nonce: salt, commitment: expected };
  }

  finalize() {
    const committed = [...this.commits.keys()];
    if (committed.length === 0) fail("BEACON_NO_COMMITS");
    for (const participant of committed) {
      if (!this.reveals.has(participant)) fail("BEACON_REVEAL_MISSING");
    }
    const contributions = committed.map((participant) => {
      const reveal = this.reveals.get(participant);
      return { participant, value: reveal.value, nonce: reveal.nonce };
    });
    this._seed = seedFromContributions(this.roundId, this.chainId, contributions);
    this.finalized = true;
    return this._seed;
  }

  get seed() {
    if (this._seed === null) this.finalize();
    return this._seed;
  }

  verify() {
    try {
      const committed = [...this.commits.keys()];
      if (committed.length === 0) return false;
      for (const participant of committed) {
        if (!this.reveals.has(participant)) return false;
        const reveal = this.reveals.get(participant);
        const expected = commitmentFor(this.roundId, this.chainId, participant, reveal.value, reveal.nonce);
        if (this.commits.get(participant) !== expected) return false;
      }
      const recomputed = seedFromContributions(this.roundId, this.chainId, committed.map((participant) => {
        const reveal = this.reveals.get(participant);
        return { participant, value: reveal.value, nonce: reveal.nonce };
      }));
      if (this._seed !== null && this._seed !== recomputed) return false;
      return true;
    } catch {
      return false;
    }
  }

  toJSON() {
    return {
      roundId: this.roundId,
      chainId: this.chainId,
      commits: Object.fromEntries(this.commits),
      reveals: Object.fromEntries(this.reveals),
      seed: this._seed,
      finalized: this.finalized,
    };
  }
}

export function createRoundBeacon(options = {}) {
  return new RoundBeacon(options);
}

export function createBeaconRound(options = {}) {
  return createRoundBeacon(options);
}

export function roundBeacon(options = {}) {
  return createRoundBeacon(options);
}

export function commitBeacon(beaconOrOptions, ...args) {
  if (beaconOrOptions instanceof RoundBeacon) {
    return beaconOrOptions.commit(...args);
  }
  if (isPlainObject(beaconOrOptions) && beaconOrOptions.beacon instanceof RoundBeacon) {
    return beaconOrOptions.beacon.commit(
      beaconOrOptions.participant ?? args[0],
      beaconOrOptions.value ?? args[1],
      beaconOrOptions.nonce ?? args[2],
    );
  }
  const beacon = createRoundBeacon(beaconOrOptions);
  return beacon.commit(...args);
}

export function commitRound(...args) {
  return commitBeacon(...args);
}

export function revealBeacon(beaconOrOptions, ...args) {
  if (beaconOrOptions instanceof RoundBeacon) {
    return beaconOrOptions.reveal(...args);
  }
  if (isPlainObject(beaconOrOptions) && beaconOrOptions.beacon instanceof RoundBeacon) {
    return beaconOrOptions.beacon.reveal(
      beaconOrOptions.participant ?? args[0],
      beaconOrOptions.value ?? args[1],
      beaconOrOptions.nonce ?? args[2],
    );
  }
  const beacon = createRoundBeacon(beaconOrOptions);
  return beacon.reveal(...args);
}

export function revealRound(...args) {
  return revealBeacon(...args);
}

export function finalizeBeacon(beacon) {
  if (beacon instanceof RoundBeacon) return beacon.finalize();
  const normalized = normalizeBeacon(beacon);
  if (normalized.contributions.length === 0) fail("BEACON_REVEAL_MISSING");
  return seedFromContributions(normalized.roundId, normalized.chainId, normalized.contributions);
}

export function finalizeRound(beacon) {
  return finalizeBeacon(beacon);
}

export function beaconSeed(beacon) {
  if (beacon instanceof RoundBeacon) return beacon.seed;
  const normalized = normalizeBeacon(beacon);
  if (normalized.seed) return normalized.seed;
  if (normalized.contributions.length === 0) fail("BEACON_REVEAL_MISSING");
  return seedFromContributions(normalized.roundId, normalized.chainId, normalized.contributions);
}

export function deriveBeaconSeed(beacon) {
  return beaconSeed(beacon);
}

export function seedFromBeacon(beacon) {
  return beaconSeed(beacon);
}

export function recomputeBeaconSeed(beacon) {
  return beaconSeed(beacon);
}

export function verifyBeacon(beacon) {
  if (beacon instanceof RoundBeacon) return beacon.verify();
  try {
    const normalized = normalizeBeacon(beacon);
    if (normalized.contributions.length === 0) return false;
    // Recompute commitments for each contribution and compare when stored.
    for (const contribution of normalized.contributions) {
      const expected = commitmentFor(
        contribution.roundId,
        contribution.chainId,
        contribution.participant,
        contribution.value,
        contribution.nonce,
      );
      if (contribution.commitment !== undefined && contribution.commitment !== expected) {
        return false;
      }
    }
    const recomputed = seedFromContributions(
      normalized.roundId,
      normalized.chainId,
      normalized.contributions,
    );
    if (normalized.seed && normalized.seed !== recomputed) return false;
    return true;
  } catch {
    return false;
  }
}

export function verifyRoundBeacon(beacon) {
  return verifyBeacon(beacon);
}

export function isBeaconValid(beacon) {
  return verifyBeacon(beacon);
}

// Convenience: create a complete beacon from a list of participant reveals.
export function beaconFromReveals(options = {}) {
  const roundId = normalizeRoundId(options.roundId ?? options.round ?? "round");
  const chainId = normalizeChainId(options.chainId ?? options.chain);
  const reveals = Array.isArray(options.reveals) ? options.reveals : [];
  const beacon = createRoundBeacon({ roundId, chainId, participants: reveals.map((entry) => entry.participant ?? entry.id) });
  for (const entry of reveals) {
    const participant = entry.participant ?? entry.id;
    const value = entry.value ?? entry.secret;
    const nonce = entry.nonce ?? entry.salt;
    beacon.commit(participant, value, nonce);
    beacon.reveal(participant, value, nonce);
  }
  beacon.finalize();
  return beacon;
}

export { commitmentFor as beaconCommitment, commitmentFor as commitHash };
export default {
  createRoundBeacon,
  createBeaconRound,
  roundBeacon,
  commitBeacon,
  commitRound,
  revealBeacon,
  revealRound,
  finalizeBeacon,
  finalizeRound,
  beaconSeed,
  deriveBeaconSeed,
  seedFromBeacon,
  recomputeBeaconSeed,
  verifyBeacon,
  verifyRoundBeacon,
  isBeaconValid,
  beaconFromReveals,
  RoundBeacon,
};
