# Durable mining lease and submission store v1

Status: single-writer store with unit and end-to-end tests and opt-in wiring into `LeaseMinerChainNode` for external-miner HTTPS and peer-mining work allocation. Default proposer behavior is unchanged. It is node-local accounting and is not a consensus rule or a Mainnet economics change.

## What it does

- Allocates non-overlapping nonce ranges for a job. The cursor is keyed by job ID, so even a proposer epoch change cannot reissue a spent range.
- Persists each lease with chain/job ID, proposer epoch, miner pseudonymous ID, request ID, lease ID, nonce start/count, expiry, and status.
- Makes duplicate lease requests idempotent. A request with the same scope returns the same lease; changed parameters for that request fail closed.
- Persists the authoritative terminal response for a submission keyed by job ID, lease ID, nonce, and solution hash in the same durable record.
- Returns the same frozen response for an exact retry, including after restart. A conflicting nonce or hash for the same lease fails closed, and the same job ID plus nonce cannot be accepted under another lease (`MINING_SUBMISSION_DUPLICATE`).
- Appends JSONL records with sequence numbers and a SHA-256 hash chain.
- Calls `fsync` before returning success. A partial tail, altered record, duplicate or overlapping allocation, malformed response, or failed write/fsync fails closed.
- Uses an exclusive lock file so a second store instance on the same path cannot allocate overlapping ranges. A stale lock after a crash fails closed until an operator inspects the directory.
- Uses owner-only file modes (`0600`) and refuses a symlinked ledger path where `O_NOFOLLOW` exists.

## Opt-in proposer wiring

`LeaseMinerChainNode` from `node/lease-miner-node.js` (an opt-in subclass of `ChainNode`) adds `listenExternalMiners({ leaseStorePath, proposerEpoch, leaseNonceCount, leaseRewardUnits, leaseMaxJobs })`. It opens one store and one `MiningLeaseCoordinator` (`node/mining-lease-coordinator.js`), and passes both to the external-miner HTTPS transport. The base `ChainNode` and legacy mode are unchanged. For the external-miner listener the lease journal is the authoritative durable acceptance record; if `peerMining` is also enabled, the peer-mining path keeps its own durable submission registry and allocates `WORK_REQUEST` ranges through the same lease store. `node.miningLeaseStore` and `node.miningLeaseCoordinator` expose the active instances while the listener is running; `node.miningRewardBalance(minerId)` reads the node-local credit. `node.close()` closes the transport before the lease store.

- Every job carries `issuedAt` and `expiresAt` in its signed commitment. `GET /job?minerId=<64 hex>` allocates or reuses the deterministic `initial` lease. `GET /job?minerId=<64 hex>&renew=1` allocates the `renew` lease for the same request slot. Both return `leaseId`, `nonceStart`, and `nonceCount`. Missing or malformed lease query data fails closed.
- `POST /solution` requires `{ jobId, nonce, minerId, leaseId }`. Legacy submission bodies are rejected in lease mode. The coordinator and store validate job issuance/expiry, proposer epoch, miner identity, nonce range, PoW proof, and lease expiry. The active HTTP job must still match. The reward is credited only after the proven submission is durably accepted, and at most once per lease.
- An exact retry after lease acceptance returns the stored terminal response, including after restart. A conflicting nonce or hash for the same lease returns 409.
- The proposer acceptance callback runs before the terminal lease record. If the lease commit fails, the pending provider work fails and no success is acknowledged. A failed write leaves no partial lease or accepted record; an uncertain `fsync` poisons the open store and fails closed until restart.
- A second proposer process or store instance on the same ledger path fails closed with `MINING_LEASE_STORE_LOCKED`. An abrupt process stop leaves the lock; an operator must inspect and remove the stale lock before restart. The restarted proposer then reuses or renews the restored lease.

## Lease lifecycle, reason codes, bounds, and safe tuning

Lifecycle: the work generator issues a job with `issuedAt`/`expiresAt` and registers it in the bounded coordinator table; it allocates a lease only through `DurableMiningLeaseStore`; a miner solves inside the assigned range and submits `{ jobId, nonce, minerId, leaseId }`; the coordinator verifies the proof, job window, lease scope, and miner identity; the store appends one terminal submission record; only then is the node-local reward credited. Expired jobs are removed on registry/coordinator prune and never accepted again. An exact replay returns the stored terminal response and never credits again, including after restart.

Stable reason codes:

- Job: `MINING_JOB_EXPIRED` (HTTP `JOB_EXPIRED`, status 410), `MINING_JOB_NOT_YET_VALID`, `MINING_JOB_UNKNOWN`, `MINING_JOB_TABLE_FULL` (503), `MINING_JOB_DUPLICATE`, `MINING_JOB_INVALID`, `MINING_JOB_ID_INVALID`, `MINING_JOB_NOT_ACTIVE`/`JOB_NOT_ACTIVE` (409).
- Lease: `MINING_LEASE_EXPIRED` (410), `MINING_LEASE_UNKNOWN`, `MINING_LEASE_REQUEST_CONFLICT`, `MINING_LEASE_RANGE_EXHAUSTED`, `MINING_LEASE_INPUT_INVALID`, `MINING_LEASE_CONFIG_INVALID`, `MINING_LEASE_STORE_LOCKED`, `MINING_LEASE_STORE_FULL`, `MINING_LEASE_STORE_POISONED`, `MINING_LEASE_LEDGER_CORRUPT`.
- Submission and reward: `MINING_SUBMISSION_CONFLICT`, `MINING_SUBMISSION_DUPLICATE`, `MINING_SUBMISSION_NONCE_OUT_OF_RANGE`, `POW_INVALID`, `MINING_REWARD_PROOF_INVALID`, and HTTP `MINER_LEASE_INVALID` (409).

Bounds:

- Lease range: `leaseNonceCount` is 1..1,000,000 per lease (default 1,000,000); P2P `WORK_REQUEST` uses a 65,536-nonce range, at most 16 leases and 1,048,576 nonces per job. Each lease stores a bounded `[nonceStart, nonceStart + nonceCount)` range.
- Time: a job lifetime is at most `MAX_MINING_JOB_TTL_MS` = 60,000 ms; `issuedAt < expiresAt`; a lease expires no later than its job and no more than 60,000 ms after creation. `MINING_JOB_EXPIRY_INVALID`/`MINING_JOB_INVALID` reject malformed or overlong windows.
- Tables: coordinator job table defaults to 256 jobs (allowed 1..4096) and evicts expired jobs before rejecting a new one with `MINING_JOB_TABLE_FULL`; the job registry is bounded the same way and evicts consumed entries by expiry; the lease journal defaults to 1,000,000 records and fails closed when full.

Safe operator tuning: set `leaseStorePath` to one node-local file and keep `proposerEpoch` stable across ordinary restarts; never share the path between processes. Lower `leaseNonceCount` or the P2P range size to reduce wasted search per client, and keep job timeouts short (for example 15..30 seconds) so late-valid windows stay narrow. `leaseMaxJobs` should be modest (default 256); `leaseRewardUnits` is a non-negative `bigint` for node-local accounting only and should stay the same across restarts if journal-seeded balances must match. Do not edit the journal; after an abrupt stop, inspect the directory, confirm the old process is gone, then remove only the stale `.lock` file before restart.

## Limits

- Single process and single writer only. It does not provide inter-process coordination beyond refusing the second writer, nor distributed atomicity.
- It is not a consensus rule and does not enable PoW consensus, rewards, validator rights, or Mainnet changes.
- A local backup or snapshot restore can roll back committed leases or accepted submissions. This store can reject expired leases at submission time, but it cannot detect that an older consistent file was restored. Production recovery needs an external monotonic anchor or independent witness.
- Capacity exhaustion fails closed. The store does not prune old leases or submissions automatically.
- Miner IDs are pseudonymous client labels, not device identity, stake, or Sybil resistance. Every proof must still be verified by the proposer.
- A multi-proposer deployment needs a shared linearizable allocator or partitioned non-overlapping nonce space. This local store cannot make independent proposers globally unique.

## Validation

`tests/mining-lease-store.test.js` covers disjoint allocation under concurrent requests, idempotent lease retry, conflicting retry rejection, restart recreation of leases and cursors, submission idempotency after restart, conflicting submission rejection, expired leases, nonce bounds, accessor-backed inputs, partial/tampered files, symlink refusal, writer locking, capacity exhaustion, and uncertain `fsync`.

`tests/mining-lease-wiring.test.js` covers opt-in lease allocation, exact terminal retry after restart, conflicting retry rejection, legacy body rejection, SIGKILL crash and stale-lock recovery with lease reuse and renewal, second-proposer lock refusal, and failed allocation/submission commits with no partial lease or accepted record.

`tests/mining-lease-e2e.test.js` covers many concurrent HTTPS lease requests with disjoint ranges and restart continuation, ChainNode HTTPS and peer-work allocation through the durable store with reward binding, duplicate acceptance from two connections and after restart with one reward, job issue time/expiry with late-valid acceptance and bounded eviction, no reward for forged/untracked/expired/wrong-miner work, and non-overlap across a proposer epoch change.
