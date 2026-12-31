# B115 report

## 1. Files reviewed
- node/chain-node.js (sync ~3060, commit ~2644, assertConsensusChainCompatible ~1153)
- node/consensus-safety.js (load, assertCanCommitChain, markCommitted, hasFinalityOverrideProof)
- node/durable-transaction-store.js
- node/hybrid-mining-transport.js, node/hybrid-message-channel.js, node/hybrid-encryption-envelope.js
- node/reward-claim-store.js (reconcileChain)
- tests/long-outage-load.test.js, tests/consensus-safety.test.js, tests/stateroot-v2-peer-sync.test.js
- docs/consensus/flake-elimination.md, plans/b114-report.md, docs/AUDIT-2026-12-31-b114.md

## 2. Root cause
The remaining long-outage-load flake was a startup halt on a stale consensus lock. A frozen validator locked on a losing proposal that gathered partial votes (non-empty polka), so B114's orphan rule (no proof + absent from chain) preserved the lock. After the live quorum committed a different block at that height with a quorum certificate, the node's own durable chain carried that proven block, but startup recovery kept the stale lock. On restart, `ConsensusSafetyStore.load()` called `assertCanCommitChain` with the local chain; the block at the lock height differed from the lock hash and the equal height prevented the B58 override, so the node halted with `CONSENSUS_LOCK_CONFLICT` before the wallet API was ready (`v4 exited before wallet API on restarted v4`).

## 3. Fix
- First attempt (rejected): expanding `ConsensusSafetyStore.load()` to clear a lock whenever the local chain replaced the locked block with a proven block. This broke the B58 invariant that a conflicting finality certificate at the same height still halts (tests/b58-consensus-lock-recovery.test.js:38/73 and the V2 fail-closed tests). Reverted node/consensus-safety.js to main (750e877b); only the orphaned-lock (no proof, absent) recovery remains.
- Correct fix (root cause): node/chain-node.js `commitBlock()` now clears a stale durable lock when the locally committed block carries its own finality proof from a strictly higher round at the lock height (Tendermint lock-release rule). This advances the safety state legitimately at commit time, so after a restart the lock is already gone and `assertCanCommitChain` (still fail-closed) sees no conflict. The sync path is untouched and remains fail-closed.
- Sync path unchanged: `adoptSyncedChain` still calls `assertConsensusChainCompatible` (fail-closed).
- Hybrid transport: downgrade rejection already enforced on /submit-share (missing packet -> SHARE_UNSEALED; suite/version mismatch -> HYBRID_CHANNEL_*_MISMATCH); no silent fallback added.

## 4. Tests
- tests/b115-restart-lock.test.js: fail-closed sync conflict; same-height conflicting proof still halts (B58 protected rule); orphaned lock recovery; lock survives when its block is present.
- tests/b115-chainnode-restart-lock.test.js: real chain-node path: a proven local commit clears the stale lock, restart does not halt, lock stays cleared, local chain unchanged.
- tests/b115-hybrid-mining-transport.test.js: round trip, version downgrade rejected, replay rejected, signed share verify.
- tests/b115-economy-share-rollback.test.js: share-batch rollback leaves no financial trace; reconcile preserves sum.
- Existing suites: consensus-safety, stateroot-v2-peer-sync, long-outage-load.

## 5. Regression test
- b115-restart-lock covers restart-with-stale-proven-lock recovery and fail-closed conflict.

## 6. Security review
- Fail-closed preserved: conflicting chains without proof still halt (assertConsensusChainCompatible unchanged).
- No new crypto; reuse existing hybrid envelope.
- No Genesis/economy value changes (90/5/5, 100 SNN/block unchanged).

## 7. No feature breakage
- Backward compatible: only clears locks that are already unrecoverable or replaced by proven blocks.

## 8. Documentation
- CHANGELOG.md 0.22.46, docs/AUDIT-2026-12-31-b115.md, this report.

## 9. Not checked
- Windows CI, real devices, Mainnet, 3-node integration evidence JSON (long-outage-load covers restart+outage+reorg on 4 nodes), deeper soak.
- Could not reproduce the original flake locally in 8 runs; fix targets the identified stale-lock path.