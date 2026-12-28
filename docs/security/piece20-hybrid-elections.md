# Piece 20: hybrid PoW + PoS elections (Phase 3.1)

Date: 2026-12-27. Status: opt-in reference implementation. The production selection
rule on main remains the legacy deterministic `proposerFor` rule.

## Step 0: what exists today and what 3.1 lacks

Existing on main:
- `chain/weights.js` provides capped integer stake weights, quorum thresholds and
  the predictable `proposerFor(weights, height, round)` selector.
- `chain/core.js` commits every block to its parent hash, transaction/evidence
  roots, optional state root and optional PoW work (`hybrid-v1`). Double-sign
  evidence slashes and jails a validator. Jail state is part of state-root V2.
- `chain/consensus.js` runs rounds, proposer checks, prevote/precommit, locks,
  timeouts, skip rule and durable anti-equivocation intents.
- `chain/vrf.js` has an RFC 9381 TAI implementation and reference vectors, but it
  is not wired into consensus. The VRF safety gate remains closed.

Missing for 3.1:
- a documented deterministic leader-independent round randomness source;
- an explicit participant/candidate-set commitment that is verified locally;
- an election rule that elects a producer and validator roster from that
  randomness, behind a pre-Genesis config flag;
- adversarial tests for replay, tampering, withholding, exclusion and restart.

## Randomness construction

The new rule is `electionRule: "hybrid-pow-pos-v1"` (default `"legacy"`).
The seed for one round is SHA-256 over the UTF-8 string:

`SNN-HYBRID-ELECTION-RANDOMNESS-v1|chainId|genesisHash|height|round|parentHeight|parentHash|candidateSetCommitment`

The parent is the committed block at `height - 1`. The candidate-set commitment
is derived from the committed state and Genesis validator roster; it is never
read from a peer. The same chain state gives the same `height`/`round` bytes on
every node. A different parent hash, height, round, chain, Genesis or candidate
set gives different bytes. A future round cannot be derived before its parent
is committed: missing or mismatched parent data refuses with
`ELECTION_RANDOMNESS_UNAVAILABLE` or `ELECTION_RANDOMNESS_MISMATCH`.

Limits: this is public hash-based beacon randomness, not a VRF. A producer who
controls the parent block can grind block contents before that parent commits,
but cannot choose the seed after commitment. PoW work and the validator quorum
are the cost limits on that grinding.

### Authoritative construction and the unwired committee VRF helper

`chain/hybrid-elections.js` (`SNN-HYBRID-ELECTION-RANDOMNESS-v1`) is the only
authoritative randomness source for Phase 3.1 hybrid elections. Main also has
`node/verified-committee-randomness.js`, which verifies an RFC 9381 ECVRF proof
for a precommitted committee scope and derives `SNN-COMMITTEE-SEED-v1`. That
helper is not imported by `chain/consensus.js`, `node/chain-node.js` or this
module. It is a separate verification primitive reserved for the closed VRF
safety gate, not a second live election source.

They differ by design: the VRF helper takes `chainId`, `committeePurpose`,
`epoch` and `candidateSetCommitment`, and requires a validator VRF proof keyed
before the output; it does not bind `height`, `round`, `parentHeight` or
`parentHash`, and Genesis/validator records do not carry authorized VRF keys.
The Phase 3.1 rule needs deterministic leader-independent bytes per height and
round that every node can recompute from committed chain data without new
Genesis fields. Wiring the VRF helper would therefore require a separate
protocol and Genesis change, so Phase 3.1 deliberately uses the public hash
construction above and does not accept VRF proofs as an alternative. Enabling
a VRF-backed rule later requires a new explicit rule name and owner approval;
it must not silently replace this construction.

## Participant and election rules

`buildCandidateSet` derives the participant list from committed `state` and
`genesis`. It keeps existing validators with positive stake at or above
`electionMinimumStake`, applies the existing `maxShareBps` weight cap, and
excludes jailed (evidence-flagged) validators, locally verified pending-evidence
validators and locally banned validators. Candidate lists are sorted and bound
into `candidateSetCommitment`.

`electRound` derives weighted draws without replacement from the fixed round
seed. It elects one producer and a validator roster (`electionValidatorCount`
0 means all eligible candidates; the producer is always included). The result
is bound by `electionDigest`. `assertElectedProducer`, `assertElectedValidator`
and `verifyElection` refuse outsiders and any changed result.

The new rule is wired into `ChainNode`/`Consensus` only when the config flag is
enabled. `normalizeElectionOptions` is called before Genesis validation, key
loading or storage work in `ChainNode` and `node/cli.js`. Defaults are legacy:
nothing about existing Testnet blocks, proposals, votes, certificates or
Genesis hashes changes unless the flag is explicitly enabled.

## Anti-tampering, withholding and collusion

- A peer cannot substitute a candidate list: receivers recompute the candidate
  set and verify the commitment; a mismatch is `ELECTION_CANDIDATE_SET_MISMATCH`.
- A validator outside the elected roster is refused with
  `ELECTION_VALIDATOR_NOT_ELECTED`; a non-elected proposer is refused with
  `ELECTION_PRODUCER_NOT_ELECTED`.
- Withholding does not give a second result for the same `(chainId, height,
  round)`: `ElectionRoundGuard` binds one digest per round and refuses a
  different attempt with `ELECTION_ROUND_REBIND`. Moving to another round is a
  normal timeout path, not a retry with the same randomness.
- Collusion assumption: the existing weight cap and >2/3 quorum rule limit any
  single validator. The honest case requires more than one third of weight to
  be independent of one operator; with very few independent validators, or with
  colluding validators holding more than two thirds, they can stall or control
  the election. Random selection is not Sybil resistance.

## Notes for the owner

The new selection rule is off by default and must not be enabled for an
existing network. Before enabling it on a new network, the owner should approve
the rule version, minimum stake, validator count, candidate exclusion policy
(including how local bans are represented), parent-hash grinding assumptions,
independent review of the hash randomness, a decision on whether to replace it
with the unwired committee VRF helper under a new rule name, and an explicit
network activation plan. Genesis, fee-ratio, exposure, signing and Mainnet
economics are unchanged.
