# Durable mining lease and submission store v1

Status: single-writer reference store with unit tests and an opt-in wiring into the external-miner HTTPS proposer path. Default proposer behavior is unchanged. It is not wired into consensus or reward accounting.

## What it does

- Allocates non-overlapping nonce ranges for a job and proposer epoch.
- Persists each lease with chain/job ID, proposer epoch, miner pseudonymous ID, request ID, lease ID, nonce start/count, expiry, and status.
- Makes duplicate lease requests idempotent. A request with the same scope returns the same lease; changed parameters for that request fail closed.
- Persists the authoritative terminal response for a submission keyed by job ID, lease ID, nonce, and solution hash in the same durable record.
- Returns the same frozen response for an exact retry, including after restart. A conflicting nonce or hash for the same lease fails closed.
- Appends JSONL records with sequence numbers and a SHA-256 hash chain.
- Calls `fsync` before returning success. A partial tail, altered record, duplicate or overlapping allocation, malformed response, or failed write/fsync fails closed.
- Uses an exclusive lock file so a second store instance on the same path cannot allocate overlapping ranges. A stale lock after a crash fails closed until an operator inspects the directory.
- Uses owner-only file modes (`0600`) and refuses a symlinked ledger path where `O_NOFOLLOW` exists.

## Opt-in proposer wiring

`LeaseMinerChainNode` from `node/lease-miner-node.js` (an opt-in subclass of `ChainNode`) adds `listenExternalMiners({ leaseStorePath, proposerEpoch, leaseNonceCount })`. It opens one store and passes it to the external-miner HTTPS transport. The base `ChainNode` and legacy mode are unchanged. The node replaces its durable submission registry with an in-memory replay registry for that listener, so the lease journal is the only durable acceptance record in lease mode. `node.close()` closes the transport before the lease store.

- `GET /job?minerId=<64 hex>` allocates or reuses the deterministic `initial` lease. `GET /job?minerId=<64 hex>&renew=1` allocates the `renew` lease for the same request slot. Both return `leaseId`, `nonceStart`, and `nonceCount`. Missing or malformed lease query data fails closed.
- `POST /solution` requires `{ jobId, nonce, minerId, leaseId }`. Legacy submission bodies are rejected in lease mode. The store validates job, proposer epoch, miner, nonce range, and expiry. The active HTTP job must still match.
- An exact retry after lease acceptance returns the stored terminal response, including after restart. A conflicting nonce or hash for the same lease returns 409.
- The proposer acceptance callback runs before the terminal lease record. If the lease commit fails, the pending provider work fails and no success is acknowledged. A failed write leaves no partial lease or accepted record; an uncertain `fsync` poisons the open store and fails closed until restart.
- A second proposer process or store instance on the same ledger path fails closed with `MINING_LEASE_STORE_LOCKED`. An abrupt process stop leaves the lock; an operator must inspect and remove the stale lock before restart. The restarted proposer then reuses or renews the restored lease.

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
