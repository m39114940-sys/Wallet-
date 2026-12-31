# B114 Report

## Files reviewed
node/chain-node.js, node/consensus-safety.js, node/hybrid-mining-transport.js, node/economic-rewards.js, node/reward-claim-store.js, node/phone-mining-supervisor.js, node/phone-resource-supervisor.js.

## Confirmed vs potential
- Confirmed: conflicting peer chains still fail closed on CONSENSUS_LOCK_CONFLICT (sync adoption calls assertConsensusChainCompatible; node halts instead of silently skipping). Reward claims can be reconciled with canonical chain; phone thresholds configurable; ledger batch rollback uses atomic write; hybrid previous keys expire.
- Fixed root cause of long-outage-load flake: startup recovery clears an orphaned durable lock only when the local chain has already replaced the locked block at its height (lock height <= chain height with a different hash). A lock present in the local chain or carrying a verified quorum proof is preserved. Persist order remains chain-first, then consensus journal, so a crash leaves the chain ahead of the journal, which initializeConsensusSafety reconciles by catching the journal up; no orphaned lock survives to halt startup.
- Potential: deeper soak and real-device behavior not exercised.

## Root cause of the long-outage-load flake (code path)
- node/consensus-safety.js ConsensusSafetyStore.load(): at startup it called assertCanCommitChain(blocks, parsed) with the local chain. An orphaned lock (lock height <= local chain height, local block hash != lock hash) made that check fail with CONSENSUS_LOCK_CONFLICT, so the node halted at startup (node/cli.js startup-error) before sync.
- node/chain-node.js initializeConsensusSafety() invokes load() then markCommitted(); a stale lock that survived a crash between a replaced chain and its journal triggered the halt.
- node/chain-node.js adoptSyncedChain() (B114) wrongly wrapped assertCanCommitChain in try/catch and returned {adopted:false} on CONSENSUS_LOCK_CONFLICT, hiding the conflict instead of failing closed.

## Why the fix is safe
- assertCanCommitChain is unchanged: conflicting finality at the same height, or a lock with no overriding proof, still throws CONSENSUS_LOCK_CONFLICT and halts.
- Sync adoption now calls assertConsensusChainCompatible (fail-closed) again, so a conflicting peer chain halts the node as before.
- Recovery only clears a lock when the local chain has already replaced the locked block at its height (or the lock has no quorum proof and is absent from the local chain). A lock present in the local chain, or carrying a verified quorum proof, is preserved, so safety commitments survive.
- Persist order stays chain-first then consensus journal; a crash leaves the chain ahead of the journal, which initializeConsensusSafety reconciles by catching the journal up. No safety check is removed or weakened, and CONSENSUS_LOCK_CONFLICT is not downgraded to a warning.

## 9 elements
1. Objective: improve restart/reorg stability and durability without changing economic values.
2. Requirements: no Genesis/economy SNN changes, no Mainnet, no tests removed/skipped, no timeout increases.
3. Restart/reorg: a conflicting peer chain still halts the node (fail-closed) on CONSENSUS_LOCK_CONFLICT; sync adoption no longer skips conflicts. An orphaned durable lock (local chain already replaced the locked block) is recovered at startup before any sync, so a restarted validator does not halt on a stale lock. A lock present in the local chain or with a verified proof is preserved.
4. Hybrid crypto: key rotation keeps previous keys only until expiry; expired keys are not used.
5. Economy: idempotency and batch rollback preserved; 90/5/5 unchanged.
6. Phone supervisor: thresholds configurable from node settings; defaults remain safe for CI/desktop.
7. Ledger: atomic batch rollback and durable reload.
8. Docs: CHANGELOG, audit, report, README index updated.
9. Version: 0.22.45.
EOF

## Regression tests added (follow-up)
- tests/b114-restart-lock.test.js (1)
- tests/b114-reward-reconcile.test.js (3)
- tests/b114-phone-thresholds.test.js (6)
- tests/b114-ledger-durability.test.js (3)
Total: 13 new tests, all passing.

## CI unblock: pre-existing B113 test regression (2026-12-31)
- `tests/stage5-integration.test.js` ("fuzz: transfer idempotency and balance invariants") failed on main and on this branch. B113 added `TRANSFER_IDEMPOTENCY_MISMATCH`, so replaying a key with a different amount now throws by design; the test replayed every key with amount 1.
- Fix: the test remembers each key's original amount and replays with that same amount. The test's intent (a replay never changes balances, sum stays 1000) is unchanged, and the mismatch rejection stays covered by `tests/economics/b113-accounting-phone.test.js`.
- Verified: `tests/stage5-integration.test.js` 12/12 pass, 3 consecutive runs; `tests/economics/b113-accounting-phone.test.js` 5/5 pass.
