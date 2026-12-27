// PIECE 20: deterministic randomness and opt-in hybrid PoW + PoS elections.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGenesisConfig, genesisBlock, genesisState } from "../chain/core.js";
import {
  ELECTION_CODES,
  ELECTION_RULES,
  ElectionRoundGuard,
  assertElectedValidator,
  buildCandidateSet,
  deriveElectionRandomness,
  electRound,
  normalizeElectionOptions,
  verifyCandidateSet,
  verifyElection,
  verifyElectionRandomness,
} from "../chain/hybrid-elections.js";
import { ChainNode } from "../node/node.js";

const KEY = (n) => n.toString(16).padStart(64, "0");
const PARENT_A = { height: 0, hash: "a".repeat(64) };
const PARENT_B = { height: 0, hash: "b".repeat(64) };

function fixture({ parent = PARENT_A, jailed = [], stake = 100n } = {}) {
  const keys = [1, 2, 3, 4, 5].map(KEY);
  const genesis = createGenesisConfig({
    chainId: "snn-piece20",
    timestamp: 1_700_000_000_000,
    allocations: [],
    validators: keys.map((publicKey) => ({ publicKey, stake: stake.toString() })),
    maxShareBps: 10_000,
  });
  const state = genesisState(genesis);
  for (const key of jailed) state.jailed.add(key);
  return { keys, genesis, state, genesisHash: genesisBlock(genesis).hash, parent };
}

function inputs(f, overrides = {}) {
  return {
    chainId: "snn-piece20",
    genesisHash: f.genesisHash,
    height: 1,
    round: 0,
    parent: f.parent,
    genesis: f.genesis,
    state: f.state,
    minimumStake: "1",
    validatorCount: 0,
    rule: ELECTION_RULES.HYBRID_POW_POS_V1,
    ...overrides,
  };
}

test("P20: election config defaults to legacy and rejects invalid values before Genesis", () => {
  assert.deepEqual(normalizeElectionOptions(), {
    electionRule: "legacy",
    electionMinimumStake: "1",
    electionValidatorCount: 0,
  });
  assert.throws(() => normalizeElectionOptions({ electionRule: "unknown" }), (error) => error.code === "ELECTION_CONFIG_INVALID");
  assert.throws(() => normalizeElectionOptions({ electionMinimumStake: "0" }), (error) => error.code === "ELECTION_CONFIG_INVALID");
  assert.throws(() => normalizeElectionOptions({ electionValidatorCount: -1 }), (error) => error.code === "ELECTION_CONFIG_INVALID");
  assert.throws(() => electRound({ ...inputs(fixture()), rule: ELECTION_RULES.LEGACY }), (error) => error.code === "ELECTION_RULE_DISABLED");
  const dir = mkdtempSync(join(tmpdir(), "snn-piece20-config-"));
  try {
    assert.throws(() => new ChainNode({ dataDir: dir, genesis: null, electionRule: "unknown" }),
      (error) => error.code === "ELECTION_CONFIG_INVALID");
    const node = new ChainNode({ dataDir: dir, genesis: fixture().genesis });
    assert.equal(node.electionOptions.electionRule, "legacy");
    assert.equal(node.consensus.electionEnabled(), false);
    const cli = fileURLToPath(new URL("../node/cli.js", import.meta.url));
    const bad = spawnSync(process.execPath, [cli, "--port", "1", "--data", dir, "--genesis", join(dir, "missing-genesis.json"),
      "--validator-key", join(dir, "missing-key.json"), "--election-rule", "unknown"], { encoding: "utf8" });
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /ELECTION_CONFIG_INVALID/);
    assert.doesNotMatch(bad.stderr, /cannot read Genesis file/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P20: same committed chain state gives the same randomness and election on two nodes", () => {
  const first = fixture();
  const second = fixture();
  const r1 = deriveElectionRandomness({
    chainId: "snn-piece20", genesisHash: first.genesisHash, height: 1, round: 0,
    parent: first.parent, candidateSetCommitment: buildCandidateSet({
      chainId: "snn-piece20", genesis: first.genesis, genesisHash: first.genesisHash,
      state: first.state, height: 1, parentHash: first.parent.hash,
    }).candidateSetCommitment,
  });
  const r2 = deriveElectionRandomness({
    chainId: "snn-piece20", genesisHash: second.genesisHash, height: 1, round: 0,
    parent: second.parent, candidateSetCommitment: buildCandidateSet({
      chainId: "snn-piece20", genesis: second.genesis, genesisHash: second.genesisHash,
      state: second.state, height: 1, parentHash: second.parent.hash,
    }).candidateSetCommitment,
  });
  assert.equal(r1.seed, r2.seed);
  verifyElectionRandomness(r1, r2);
  const e1 = electRound(inputs(first));
  const e2 = electRound(inputs(second));
  assert.equal(e1.seed, e2.seed);
  assert.equal(e1.producer, e2.producer);
  assert.deepEqual(e1.validators, e2.validators);
  assert.equal(e1.electionDigest, e2.electionDigest);
  assert.equal(verifyElection(e2, inputs(second)).electionDigest, e1.electionDigest);
});

test("P20: different chain state or round never reuses randomness", () => {
  const f = fixture();
  const a = electRound(inputs(f));
  const otherParent = electRound(inputs(f, { parent: PARENT_B }));
  const nextRound = electRound(inputs(f, { round: 1 }));
  assert.notEqual(a.seed, otherParent.seed);
  assert.notEqual(a.seed, nextRound.seed);
  assert.notEqual(a.candidateSet.candidateSetCommitment, otherParent.candidateSet.candidateSetCommitment);
  const changedState = fixture({ jailed: [KEY(1)] });
  const changed = electRound(inputs(changedState));
  assert.notEqual(a.seed, changed.seed);
  assert.throws(() => verifyElectionRandomness(a.randomness, nextRound.randomness),
    (error) => error.code === "ELECTION_RANDOMNESS_MISMATCH");
});

test("P20: producer cannot predict the next round before its seed commits", () => {
  const f = fixture();
  assert.throws(() => electRound(inputs(f, { parent: null })), (error) => error.code === "ELECTION_RANDOMNESS_UNAVAILABLE");
  assert.throws(() => electRound(inputs(f, { parent: { height: 1, hash: PARENT_A.hash } })),
    (error) => error.code === "ELECTION_RANDOMNESS_MISMATCH");
  const commitment = buildCandidateSet({
    chainId: "snn-piece20", genesis: f.genesis, genesisHash: f.genesisHash,
    state: f.state, height: 2, parentHash: PARENT_A.hash,
  }).candidateSetCommitment;
  assert.throws(() => deriveElectionRandomness({
    chainId: "snn-piece20", genesisHash: f.genesisHash, height: 2, round: 0,
    parent: f.parent, candidateSetCommitment: commitment,
  }), (error) => error.code === "ELECTION_RANDOMNESS_MISMATCH");
  assert.throws(() => electRound(inputs(f, { parent: { height: 0, hash: "not-a-hash" } })),
    (error) => error.code === "ELECTION_RANDOMNESS_UNAVAILABLE");
});

test("P20: tampered candidate list is refused with its stable code", () => {
  const f = fixture();
  const built = electRound(inputs(f));
  const tampered = {
    ...built.candidateSet,
    candidates: built.candidateSet.candidates.map((candidate, index) =>
      index === 0 ? { ...candidate, stake: "999999" } : candidate),
  };
  assert.throws(() => verifyCandidateSet(tampered, built.candidateSet),
    (error) => error.code === "ELECTION_CANDIDATE_SET_MISMATCH");
  const missing = { ...built.candidateSet, candidates: built.candidateSet.candidates.slice(1) };
  assert.throws(() => verifyCandidateSet(missing, built.candidateSet),
    (error) => error.code === "ELECTION_CANDIDATE_SET_MISMATCH");
  assert.throws(() => verifyCandidateSet({ candidates: [] }, built.candidateSet),
    (error) => error.code === "ELECTION_CANDIDATE_SET_INVALID");
});

test("P20: validator outside the elected set is refused", () => {
  const f = fixture();
  const election = electRound(inputs(f, { validatorCount: 2 }));
  assert.equal(election.validators.length, 2);
  assert.ok(election.validators.includes(election.producer));
  for (const key of election.validators) assertElectedValidator(election, key);
  const outsider = f.keys.find((key) => !election.validators.includes(key));
  assert.ok(outsider);
  assert.throws(() => assertElectedValidator(election, outsider),
    (error) => error.code === "ELECTION_VALIDATOR_NOT_ELECTED");
  const single = electRound(inputs(f, { validatorCount: 1 }));
  assert.deepEqual(single.validators, [single.producer]);
  const nonProducer = f.keys.find((key) => key !== single.producer);
  assert.throws(() => assertElectedValidator(single, nonProducer),
    (error) => error.code === "ELECTION_VALIDATOR_NOT_ELECTED");
});

test("P20: jailed, evidence-flagged, banned and below-minimum-stake peers are excluded", () => {
  const f = fixture();
  const jailed = f.keys[0];
  const evidenceFlagged = f.keys[1];
  const banned = f.keys[2];
  f.state.jailed.add(jailed);
  const candidateSet = buildCandidateSet({
    chainId: "snn-piece20", genesis: f.genesis, genesisHash: f.genesisHash,
    state: f.state, bannedValidators: [evidenceFlagged, banned],
    height: 1, parentHash: f.parent.hash, minimumStake: "100",
  });
  assert.deepEqual(candidateSet.candidates.map((candidate) => candidate.publicKey), [f.keys[3], f.keys[4]]);
  const election = electRound(inputs(f, { bannedValidators: [evidenceFlagged, banned] }));
  assert.ok(!election.validators.includes(jailed));
  assert.ok(!election.validators.includes(evidenceFlagged));
  assert.ok(!election.validators.includes(banned));
  const lowStake = createGenesisConfig({
    chainId: "snn-piece20-low", timestamp: 1, allocations: [],
    validators: f.keys.map((publicKey, index) => ({ publicKey, stake: String(index === 0 ? 50 : 100) })),
    maxShareBps: 10_000,
  });
  const lowState = genesisState(lowStake);
  const filtered = buildCandidateSet({
    chainId: "snn-piece20-low", genesis: lowStake, genesisHash: genesisBlock(lowStake).hash,
    state: lowState, height: 1, parentHash: f.parent.hash, minimumStake: "100",
  });
  assert.ok(!filtered.candidates.some((candidate) => candidate.publicKey === f.keys[0]));
  assert.throws(() => buildCandidateSet({
    chainId: "snn-piece20", genesis: f.genesis, genesisHash: f.genesisHash,
    state: f.state, bannedValidators: [...f.keys],
    height: 1, parentHash: f.parent.hash,
  }), (error) => error.code === "ELECTION_NO_PARTICIPANTS");
});

test("P20: withholding a message does not give a second election attempt", () => {
  const f = fixture();
  const elections = Array.from({ length: 5 }, () => electRound(inputs(f)));
  assert.ok(elections.every((election) => election.electionDigest === elections[0].electionDigest));
  const guard = new ElectionRoundGuard();
  guard.bind(elections[0]);
  assert.equal(guard.bind(electRound(inputs(f))).electionDigest, elections[0].electionDigest);
  const changed = electRound(inputs(f, { state: fixture({ jailed: [KEY(1)] }).state }));
  assert.throws(() => guard.bind(changed), (error) => error.code === "ELECTION_ROUND_REBIND");
  assert.throws(() => verifyElection({ ...elections[0], producer: f.keys.find((key) => key !== elections[0].producer) }, inputs(f)),
    (error) => error.code === "ELECTION_ROUND_MISMATCH");
});

test("P20: node restart mid-round restores the same election deterministically", () => {
  const f = fixture();
  const first = electRound(inputs(f));
  const guard = new ElectionRoundGuard();
  guard.bind(first);
  const snapshot = JSON.parse(JSON.stringify(guard.snapshot()));
  const restarted = new ElectionRoundGuard().restore(snapshot);
  assert.equal(restarted.digestFor("snn-piece20", 1, 0), first.electionDigest);
  const recovered = electRound(inputs(fixture()));
  assert.equal(restarted.bind(recovered).electionDigest, first.electionDigest);
  assert.equal(recovered.producer, first.producer);
  assert.deepEqual(recovered.validators, first.validators);
  const different = electRound(inputs(f, { round: 1 }));
  assert.equal(different.electionDigest === first.electionDigest, false);
});
