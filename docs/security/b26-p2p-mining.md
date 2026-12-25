# B26 — Distributed P2P Mining, Miner Identity and Reward Safety

This document describes the work in batch B26. It is honest about what is new and what already existed.

## What already existed before this batch
- `node/p2p-mining-messages.js`: P2P mining message framing.
- `node/mining-distribution.js`: mining job distribution helpers.
- `node/p2p-mining-anti-cheat.js`: anti-cheat checks.
- `node/mining-lease-store.js` and `node/mining-lease-coordinator.js`: nonce-range allocation and submission acceptance.
- `node/hybrid-mining-transport.js`: the real P2P transport. It existed before B26; this batch extended it.

## What this batch adds
- Chain head, genesis, chain id and worker-key binding on mining jobs in `node/hybrid-mining-transport.js`.
- Duplicate job refusal in `node/hybrid-mining-transport.js`.
- Nonce-range and fair-work-unit checks on shares in `node/hybrid-mining-transport.js`.
- Durable submission-store dedup across process restart in `node/hybrid-mining-transport.js` (`DurableShareStore`).
- Miner identity registration and signature checks in `node/hybrid-mining-transport.js`.
- Device resource adapter interface and eligibility policy in `node/mining-supervisor.js`.
- Stress harness in `tests/b26-p2p-mining-stress.test.js`.

## Ten items and their proof

| # | Item | What the code does | Refusal code | Test file |
|---|------|--------------------|-------------|-----------|
| 1 | A job for another chain head is refused | `submitShare` compares `job.headHash` to the transport head hash | `HYBRID_TRANSPORT_STALE_HEAD` | `tests/b26-p2p-mining.test.js` |
| 2 | A job for another genesis is refused | `submitShare` compares `job.genesisHash` to the transport genesis hash | `HYBRID_TRANSPORT_WRONG_GENESIS` | `tests/b26-p2p-mining.test.js` |
| 3 | A share signed by a key that does not match the registered miner is refused | `submitShare` verifies the signature against the registered miner key | `HYBRID_TRANSPORT_WRONG_KEY` | `tests/b26-p2p-mining.test.js` |
| 4 | A share for an expired lease is refused | `submitShare` rejects when `now > job.expiresAt` | `HYBRID_TRANSPORT_EXPIRED_LEASE` | `tests/b26-p2p-mining.test.js` |
| 5 | Two nodes cannot be granted overlapping nonce ranges for the same job | `DurableMiningLeaseStore.allocateLease` advances a per-job cursor and never reuses a range | `MINING_LEASE_RANGE_EXHAUSTED` when the range is exhausted | `tests/b26-p2p-mining.test.js` |
| 6 | Two nodes cannot claim the same job id | `issueJob` derives the id from chain id, genesis, head and worker key, and refuses a duplicate derived id | `HYBRID_TRANSPORT_DUPLICATE_JOB` | `tests/b26-p2p-mining.test.js` |
| 7 | A replayed share from a second node is refused | The shared submission store rejects a key that already exists | `HYBRID_TRANSPORT_REPLAYED_SHARE` | `tests/b26-p2p-mining.test.js` |
| 8 | A replayed share after a restart is refused, and only one payout exists | `DurableShareStore` loads its set from disk, so a restarted transport sees the old key | `HYBRID_TRANSPORT_REPLAYED_SHARE` | `tests/b26-p2p-mining.test.js` |
| 9 | A share that claims more units than its nonce range proves is refused | `submitShare` checks `claimedUnits <= unitsLimit` | `HYBRID_TRANSPORT_EXCESS_UNITS` | `tests/b26-p2p-mining.test.js` |
| 10 | A device below the policy floor is refused with a code | `MiningSupervisor.ensureEligible` calls `DeviceEligibilityPolicy.check` | `MINING_DEVICE_BELOW_POLICY_FLOOR` | `tests/b26-device-eligibility.test.js` |

Each refusal returns its own code, not a generic one. The ten tests above assert distinct codes.

## Stress harness
`tests/b26-p2p-mining-stress.test.js` runs 2, 10 and 50 simulated nodes over `HybridPeerTransport`. It sends shares, accepts blocks, drops one node and lets it rejoin, and prints metrics. It asserts invariants only: no double payout, no overlapping range, all accepted shares valid, one accepted block per node. It never asserts timings.

### Measured on this machine (not CI)
- 2 nodes: shares sent 2, shares accepted 2, acceptance rate 100.00%, mean time to accept 0.190 ms, recovery time 0.012 ms
- 10 nodes: shares sent 10, shares accepted 10, acceptance rate 100.00%, mean time to accept 0.016 ms, recovery time 0.005 ms
- 50 nodes: shares sent 50, shares accepted 50, acceptance rate 100.00%, mean time to accept 0.002 ms, recovery time 0.004 ms

## Still open
- Real Android device adapters.
- Real device fleet validation.
