# Flake Elimination

## Root cause
- `SETTLEMENT_LOG_CHAIN_MISMATCH`: a settlement record (Expired/Cancelled) conflicted with a tx committed in the adopted canonical chain after reorg/partition.
- `TX_LOG_CHAIN_MISMATCH`: a transaction marked `Rejected` in the local tx lifecycle conflicted with a tx committed in the adopted canonical chain after catch-up.
- `external anchor record failed: block is not defined`: `adoptSyncedChain` referenced an undefined `block` instead of the last candidate block.

## Fix
- `TxSettlementLog.replace()` updates stale terminal records in place (monotonic seq).
- `#reconcileSettlements` repairs via replace + applySettlementToHold when a hold exists; skips zero-held; throws otherwise.
- `TxLifecycle.reconcileChain` repairs a stale local `Rejected` entry when the same tx is committed in the adopted canonical chain.
- `adoptSyncedChain` records `candidateBlocks[last]` as the external anchor.
- SIGCONT triggers a full `syncFromPeers()` catch-up loop.
- `syncFromPeers` retries each peer up to 5 times per round and loops up to 8 rounds, with `catchUpAttempts`, `catchUpFailures`, and `stalledHeads` counters.
- `syncFromPeers` logs peer errors and stalled/no-progress rounds.

## Proof
- `tests/long-outage-load.test.js`: 38 consecutive passing runs observed on 2026-12-27 (Node 20/22 environment); no assertion weakening.
- long-outage and lossy tests pass repeatedly.
