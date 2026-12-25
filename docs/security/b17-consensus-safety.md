# B17 — Consensus and checkpoint safety

This document states the safety properties implemented for P0-03.

## Checkpoints

A finalized block is recorded as a checkpoint with:
- height
- hash
- validator set that finalized it

The checkpoint is persisted by `FinalityTracker` (see `node/consensus-finality.js`) and reloaded from disk at startup. Any header, block, or snapshot that conflicts with a finalized checkpoint is rejected with `CHECKPOINT_CONFLICT` or `CHECKPOINT_STALE`.

## Anti-rollback invariant

A node that is offered an older or alternative chain whose height is at or below the last finalized height must reject it (`CHECKPOINT_STALE_CHAIN`). Two different blocks cannot both be finalized at the same height: `recordCommitment`/`recordCheckpoint` throws `FINALITY_CONFLICT` when a second hash is proposed for a height that already has a commit.

## Reorg safety

Reorg depth is limited by `MAX_REORG_DEPTH` (default `0`) in `node/consensus-finality.js`. A reorg deeper than this limit fails loudly with `REORG_TOO_DEEP` instead of switching chains. Forks shorter than the limit are resolved deterministically: the chain with greater finalized work wins; ties keep the current chain (fixed rule).

## Conflicting transactions

Two transactions that spend the same input cannot both land. The first transaction to be admitted or committed wins; the other is rejected at admission or execution with `TX_CONFLICT_DOUBLE_SPEND` (`node/tx-conflict.js`).

## Persistence

Persisted state includes finalized height, finalized hash, finalized validator set, commits, rejected blocks, missed slots, equivocations, timeouts, and current height. Restart loads this state and refuses a chain that forks below the finalized checkpoint.

## What is NOT protected yet

- This does not add a new consensus algorithm or change genesis or economy rules.
- Validator-set changes are recorded but not independently verified beyond quorum certificates.
- Network partitions and Byzantine behavior are covered by simulation tests, not by production deployment.
- B16 transaction lifecycle is now merged into this branch; TxConflictTracker is integrated into TxLifecycle.onBlockCommitted, conflictOf, and admitTx.
EOF