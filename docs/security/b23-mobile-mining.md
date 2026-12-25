# Phone Mining End to End (B23, P1-04)

**Status:** Implemented. Proves the phone mining path from miner key to reward on the real path, with real Ed25519 keys, real proof of work and a real reward on the chain. No changes to economics, Genesis, fee numbers or consensus rules.

## What is proved

- A miner key is created on the phone as an Ed25519 account (32-byte public key), hashed into a 64-hex miner id.
- The phone requests a bounded nonce lease, solves the proof of work, and submits the share.
- The node verifies the proof of work and the lease, builds the block, and credits a reward to the miner id that earned it.
- A share from an unauthorized key is refused with an explicit code and no reward.
- The same share sent twice does not pay twice, even across a restart.
- A miner that stops and returns on the same lease keeps earned shares and gains no extra ones.
- Share payloads are size capped; the lease store is capacity bounded.

## Tests

`tests/b23-mobile-mining.test.js`: 6 tests covering the full path, unauthorized key, duplicate share, restart safety, bounded payload, and bounded metrics.

## Error codes

`MINER_BODY_TOO_LARGE`, `MINING_LEASE_UNKNOWN`, `MINING_LEASE_INVALID`, `MINER_BAD_SUBMISSION`, `MINING_JOB_ALREADY_CONSUMED`, `MINING_LEASE_STORE_FULL`.

## Metrics

`leaseCoordinator.rewardBalance(minerId)`, `leaseCoordinator.rewardCredits()`, `leaseCoordinator.stats().creditedSubmissions`, transport `p2pAbuseStats()`.

## Scenario table

| Scenario | Proving test | Error code | Metric |
|---|---|---|---|
| Full path key to reward | `B23: full path from miner key to reward on chain` | (none on success) | `rewardBalance(minerId) === 1n`, `rewardCredits()[0].minerId` |
| Unauthorized miner key | `B23: unauthorized miner key is refused with explicit code` | `MINING_LEASE_UNKNOWN` / `MINER_LEASE_INVALID` | `rewardBalance(attacker) === 0n` |
| Duplicate share not paid twice | `B23: same share sent twice does not pay twice` | `MINING_JOB_ALREADY_CONSUMED` | `rewardBalance(minerId)` unchanged |
| Restart preserves earned shares | `B23: restart on same lease preserves earned shares` | (none) | `rewardBalance(minerId)` after reopen |
| Bounded share payload | `B23: bounded share payload rejected before allocation` | `MINER_BODY_TOO_LARGE` | HTTP 413 |
| Bounded store and metrics | `B23: share store and coordinator expose bounded metrics` | `MINING_LEASE_STORE_FULL` | `stats().creditedSubmissions` |
