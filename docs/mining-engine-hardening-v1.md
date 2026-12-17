# Mining engine hardening and readiness boundary

**Status:** implementation branch; not a Mainnet activation or a claim of independent mining.

## Implemented in this change

- A cooperative asynchronous PoW search runs in bounded nonce chunks and yields to the Node.js event loop between chunks.
- Mining can be cancelled through an AbortSignal; cancellation is checked before the first hash and between chunks.
- Search bounds are checked as safe integers, including the final nonce, so the search cannot silently cross JavaScript's exact-integer boundary.
- The async miner uses the same domain-separated double-SHA-256 header preimage as the synchronous reference miner. It does not alter block hashes, targets, consensus votes, or Genesis.
- Retarget arithmetic rejects non-BigInt values, zero/negative/out-of-range targets, and inverted target bounds before arithmetic.
- A strict external-miner job contract binds chain ID, height, parent hash, Merkle root, timestamp, locally derived target, expiry, and a domain-separated job ID.
- Submission verification accepts only a job ID and safe-integer nonce, rechecks the current local tip and locally derived target, verifies PoW independently, and returns a deterministic submission ID.
- External mining acceptance reads the live node tip at solution acceptance and again before returning the candidate; a parent/height/hash/timestamp change rejects the result as stale instead of validating against the old captured parent.
- A bounded process-local registry supports expiry/stale-tip pruning, capacity limits, and one accepted solution per active job.
- Hostile accessors, symbol fields, unknown fields, stale jobs, expired jobs, cross-chain reuse, and target downgrades are rejected.
- Hybrid node block assembly uses the cooperative async sealing path. Testnet remains on its existing non-PoW path.

## External miner job contract

The new node/mining-job-contract.js module is a pure reference verifier, not a live P2P service. The local node must derive expectedTarget from its validated ancestor history before issuing a job. The job fixes the block timestamp and transaction/evidence Merkle root; an external miner returns only { jobId, nonce }. The receiver must rebuild the candidate block locally and run the normal full block and consensus validation.

The MiningJobRegistry provides only process-local, bounded single-use acceptance. Its consumed-job record is lost on process restart and is not shared across multiple node instances. It is not a persistent anti-replay guarantee. This change still does not include a durable replay cache, rate limiter, authenticated P2P message, job broadcast, or external-miner listener.

## Security properties and limits

- The target remains derived from the parent chain and configured Genesis values; a miner cannot choose an easier target.
- Work remains bound to chain ID, height, parent hash, Merkle root, timestamp, target, and nonce.
- A valid PoW result is only a candidate block. It does not grant authority to sign proposals, prevotes, precommits, or commit certificates.
- This change does not prevent hash-power concentration, Sybil identities, pool concentration, or selfish-mining strategies.
- Cooperative yielding protects node responsiveness; it does not make CPU mining fast or energy efficient.
- The current proposer still assembles and mines its own block. A permissionless external-miner job/submission protocol is not connected to P2P or block production yet.
- Live node assembly passes a node-lifecycle AbortSignal and a live-tip reader to the external miner verifier. Stopping or closing the node cancels the active request; if the chain tip changes while the miner is working, its result is rejected at acceptance. The remote worker is not proactively interrupted on every tip change, so it may continue wasting work until it returns or reaches its deadline. A stale-tip result is not sent through the local-mining fallback; the proposer must rebuild from the new tip.
- No reward, issuance, fee, stake, Genesis, Testnet, Mainnet, quorum, or validator policy is changed.

## Required next stages before independent mining

1. Integrate job creation with the local block builder so transaction/evidence commitments and expected target come from validated node state.
2. Define a bounded authenticated P2P job/submission message with per-peer quotas, request correlation, expiry, and backpressure.
3. Replace the process-local registry with a bounded persistent or consensus-safe deduplication policy for submission IDs before production use.
4. Reject stale jobs after parent/height changes and reject replay across chains, job IDs, and epochs.
5. Rebuild the candidate locally, then pass it through full block validation and unchanged proposer/validator consensus.
6. Benchmark CPU, memory, event-loop delay, network propagation, and abuse resistance under realistic difficulty before setting Mainnet parameters.

## Release gate

Do not enable independent mining or select Mainnet difficulty/economic parameters until the P2P job protocol, stale-work policy, anti-abuse limits, benchmark evidence, and an independent security review are complete.
