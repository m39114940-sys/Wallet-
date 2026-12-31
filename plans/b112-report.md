# B112 Report

## Files reviewed
scripts/run-tests.mjs, .github/workflows/test.yml, node/mining-p2p-service.js, node/hybrid-mining-transport.js, node/reward-claim-store.js, node/chain-node.js, node/jsonrpc.js.

## Confirmed vs potential
- Confirmed: miningMetrics duplicate counter overwrite; issueJob mass-assignment.
- Potential: appendLine O(n^2); idempotency replay skips hybrid verification.

## Confidence
- Sharding: 100% (401 files, 101+100+100+100).
- Fix 1: high. Fix 2: high.

## 9 elements
1. Objective: speed up CI test job via 4 shards + 2 real fixes.
2. Requirements: no tests removed/skipped, no timeout increase, no Genesis/economy changes.
3. Sharding: deterministic modulo partition, verify/list helpers.
4. Security fixes: 2 confirmed.
5. Docs: CHANGELOG, audit, report, README index.
6. Version: 0.22.43.
7. Verification: partition verified; fixes applied.
8. Not checked: Windows CI, real devices, Mainnet, soak.
9. Next: run 4 shards locally (in progress).
