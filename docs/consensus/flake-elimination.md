# Flake Elimination

## Root cause
- `SETTLEMENT_LOG_CHAIN_MISMATCH`: a settlement record (Expired/Cancelled) conflicted with a tx committed in the adopted canonical chain after reorg/partition.

## Fix
- `TxSettlementLog.replace()` updates stale terminal records in place (monotonic seq).
- `#reconcileSettlements` repairs via replace + applySettlementToHold when a hold exists; skips zero-held; throws otherwise.
- SIGCONT triggers `syncFromPeers()` immediately.
- `syncFromPeers` retries per peer up to 3 times.

## Proof
- long-outage and lossy tests pass repeatedly (10x in CI via flake-watch).
- No assertion weakening.
EOF