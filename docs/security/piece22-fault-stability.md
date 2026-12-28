# Piece 22: stability under faults (roadmap 3.3)

Date: 2026-12-28. Status: isolated policy modules and tests. Nothing here is wired
into ChainNode, CLI, gossip, consensus, Genesis, or Mainnet. New policy flags
default OFF and are validated before use. No consensus rule, genesis, fee,
randomness source, signing mode, or network default is changed.

## What already existed on main

- `chain/forkchoice.js`: pure work calculation, committed-prefix check, and
  local adoption rule. Equal work keeps the local chain (`lighter`/`diverges`).
- `node/consensus-finality.js`: `FinalityTracker` stores finalized height, hash,
  the finalized validator set, commits, checkpoints, missed slots, equivocation
  evidence, timeouts, persistence and restart recovery. It refuses a second
  block at one finalized height with `FINALITY_CONFLICT` or `CHECKPOINT_CONFLICT`,
  stale chains with `CHECKPOINT_STALE_CHAIN`, and reorgs past `MAX_REORG_DEPTH`
  (default `0`) with `REORG_TOO_DEEP`.
- `chain/consensus.js`: one prevote and one precommit per validator and round,
  duplicate vote suppression, equivocation evidence, a bounded future-round
  window, and resend of recent messages.
- `node/validator-committees.js`: deterministic committee partitioning.
- Piece 20 hybrid elections (`chain/hybrid-elections.js`) remain the single
  authoritative randomness source. Piece 21 participant and assignment modules
  remain isolated and default OFF.
- Partition tests: the 3-process stop/restart test
  (`tests/partition-reconnect.test.js`), the 4-process 2-2 live partition/heal
  test (`tests/partition-heal-network.test.js`), and the dry-run partition-heal
  sync step (`node/dryrun-testnet.js`).
- `docs/security/b17-consensus-safety.md` documents checkpoints, anti-rollback,
  reorg depth, conflicting transactions, and persistence.

## What was missing and what this piece adds

### A1. Competing blocks — `node/competing-blocks.js`

This module does not add a second fork-choice implementation. It reuses
`chain/forkchoice.js` and `FinalityTracker`. `chain/forkchoice.js` is extended
with two pure helpers:

- `compareCanonicalChains(first, second, config)`: fixed canonical order:
  greater cumulative work first, then greater chain length, then lower tip hash.
- `selectCanonicalChain(candidates, config)`: picks the winner from any arrival
  order. The existing `decideAdoption` rule is unchanged.

`evaluateCompetingChains` evaluates candidates at the same height or different
parents, equal or unequal work, and candidates below or conflicting with a
finalized checkpoint. Conflicting candidates are refused with existing
`CHECKPOINT_STALE_CHAIN` or `CHECKPOINT_CONFLICT`. If no candidate is eligible,
the call fails closed with `COMPETING_BLOCK_NO_ELIGIBLE_CHAIN` and
`causeCode` set to the existing rejection code. `applyCompetingCandidate`
applies the existing reorg limit (`REORG_TOO_DEEP`) and finality prefix check.
`recordFinalizedWinner` writes through `FinalityTracker`; conflicting finality
is refused with `FINALITY_CONFLICT` (or `CHECKPOINT_CONFLICT` for block checks).

New codes: `COMPETING_BLOCK_INVALID`, `COMPETING_BLOCK_CANDIDATE_INVALID`,
`COMPETING_BLOCK_NO_CANDIDATES`, `COMPETING_BLOCK_NO_ELIGIBLE_CHAIN`.
`selectCanonicalChain` throws `CANONICAL_CANDIDATES_INVALID` for an empty list.

### A2. Validator-set change safety — `node/validator-set-policy.js`

The policy normalizer defaults `enabled: false`
(`VALIDATOR_SET_POLICY_INVALID` for bad config; any operation while disabled
fails with `VALIDATOR_SET_POLICY_DISABLED`). `ValidatorSetController`:

- proposes a set change while lower heights are still pending finality; the
  change stays pending until its block finalizes (`VALIDATOR_SET_CHANGE_STALE`
  if at or below the finalized height, `VALIDATOR_SET_CHANGE_PENDING` if the
  pending limit is full, `VALIDATOR_SET_CHANGE_DUPLICATE` for reuse);
- refuses a change that lowers weight or quorum threshold with
  `VALIDATOR_SET_QUORUM_DOWNGRADE`; the check is `quorumThreshold(total) =
  floor(2 * total / 3) + 1` and `nextTotal >= currentTotal`;
- verifies quorum certificates bound to the epoch that produced them
  (`VALIDATOR_SET_CERTIFICATE_EPOCH_MISMATCH`,
  `VALIDATOR_SET_SIGNER_OUTSIDE_EPOCH`,
  `VALIDATOR_SET_CERTIFICATE_NO_QUORUM`,
  `VALIDATOR_SET_CERTIFICATE_INVALID`);
- refuses a vote or block signer outside that epoch's set with
  `VALIDATOR_SET_SIGNER_OUTSIDE_EPOCH` or `VALIDATOR_SET_EPOCH_MISMATCH`;
- records a finalized change block through `FinalityTracker.recordCommitment`
  with the producing epoch's validator list, so `FinalityTracker` remains the
  single place that records the validator set of a finalized block. Redelivery
  of the same change block is idempotent; a conflicting block at that height
  fails with `FINALITY_CONFLICT`.

`deriveEffectiveValidatorSet` is a pure reducer over committed chain state. The
same chain state gives the same sorted set and SHA-256 digest on every node. If
a finality tracker is supplied, the latest finalized validator list must match
the epoch set that certified that height, or the call fails with
`VALIDATOR_SET_FINALITY_MISMATCH`. Other codes:
`VALIDATOR_SET_SET_INVALID`, `VALIDATOR_SET_EPOCH_INVALID`,
`VALIDATOR_SET_HEIGHT_INVALID`, `VALIDATOR_SET_CHANGE_INVALID`,
`VALIDATOR_SET_CHANGE_HEIGHT_MISMATCH`, `VALIDATOR_SET_CHAIN_INVALID`.

### A3. Lost and late messages — `node/fault-message-buffer.js`

`FaultMessageBuffer` is a bounded pure state machine for votes, proposals and
blocks. Identical messages are idempotent (`MESSAGE_DUPLICATE`), messages for
heights below the next expected height are not re-applied (`MESSAGE_LATE`),
messages ahead of the next height are buffered up to `maxBuffered` and drain in
a deterministic order once the missing height arrives. A full buffer fails
closed with `MESSAGE_BUFFER_FULL`; messages too far ahead fail with
`MESSAGE_TOO_FAR_AHEAD`; malformed input fails with `MESSAGE_INVALID`; a
second finalization at one height with a different hash fails with
`MESSAGE_DOUBLE_FINALIZATION`; finalization of an unapplied height fails with
`MESSAGE_FINALIZE_NOT_APPLIED`. Seen and finalized maps are bounded.
`MESSAGE_BUFFER_POLICY_INVALID` covers bad limits. No double count and no double
finalization occur on duplicate, late or out-of-order input.

### A4. Partition detection and reconnect — `node/partition-detector.js`

`PartitionDetector` computes partition state from missing messages over a
bounded window. The policy defaults `enabled: false`
(`PARTITION_POLICY_INVALID` / `PARTITION_POLICY_DISABLED`). Expected and
observed party lists are canonicalized and de-duplicated. An observed party
outside the expected set fails with `PARTITION_UNKNOWN_PARTY`; a conflicting
record for the same height/round fails with `PARTITION_RECORD_CONFLICT`; bad
records fail with `PARTITION_RECORD_INVALID`. State is a pure function of the
window and is reported as `healthy`, `degraded` or `partitioned` with missing
parties, counts, last clean streak, and a digest that matches on two nodes.

`computeObservedPower` counts only expected validators that sent a message and
keeps the total at the full expected-set total, so a missing party cannot lower
quorum. `assertNoSubstitution` refuses an effective list with a party outside
the expected set (`PARTITION_SUBSTITUTION_FORBIDDEN`). `snapshot()` and
`restore()` support a restart mid-partition; policy mismatch or a bad digest
fails with `PARTITION_RESTORE_INVALID`. The live 3-process and 4-process
partition tests are unchanged; this module adds deterministic state and
restart coverage.

### A5. Consensus recovery after faults — `node/consensus-recovery.js`

`recoverNode` reuses `FinalityTracker` and `chain/forkchoice.js`. The policy
defaults `enabled: false` (`RECOVERY_POLICY_INVALID` / `RECOVERY_POLICY_DISABLED`).
A node that fell behind adopts an offered canonical chain that keeps its
prefix (`reason: "catch_up"`), an already-current node is idempotent
(`already_current`), and a divergent unfinalized tail must pass the existing
reorg limit (`REORG_TOO_DEEP`) and canonical order, or the call fails with
`RECOVERY_TIP_MISMATCH`. Conflicting local or canonical state fails with the
existing `CHECKPOINT_CONFLICT` / `CHECKPOINT_STALE_CHAIN`. Bad chains fail with
`RECOVERY_CHAIN_INVALID`. Restart from persisted finality in tests uses the
existing `FinalityTracker.recover()`. Repeated faults then heal produce the
same tip as no faults.

### B. Test hardening

`tests/piece22-recovery-matrix.test.js` adds a fixed, deterministic 4-node
fault matrix: one node down, one slow (out-of-order buffered messages), one
restarted from disk, one partitioned then healed (detector snapshot/restore),
and two nodes down together. It uses no timers and no random source. The
existing live partition tests are not weakened and production limits and
defaults are not changed.

## Owner approval and activation boundary

The owner must approve each new policy separately, its flag, and any future
pre-Genesis validation path before wiring: the canonical tie rule, set-change
quorum non-decrease rule and epoch model, message-buffer limits, partition
window and thresholds, and recovery policy. All four new modules are isolated
and default OFF. Genesis, consensus defaults, fees, randomness, signing, and
Mainnet activation remain unchanged.

## Regression risk

Default behaviour is unchanged because no module is imported by production
node code and every new policy flag defaults OFF. If wired later, the main
risks are a set-change policy that refuses legitimate stake reductions, buffer
limits that are too small for real gossip bursts, partition windows that are
too short for slow links, and reliance on declared validator identity strings
instead of verified key ownership. Live partition tests still depend on
process timing; the new deterministic tests do not replace them.
