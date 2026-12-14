# Mining engine hardening and readiness boundary

**Status:** implementation branch; not a Mainnet activation or a claim of independent mining.

## Implemented in this change

- A cooperative asynchronous PoW search runs in bounded nonce chunks and yields to the Node.js event loop between chunks.
- Mining can be cancelled through an AbortSignal; cancellation is checked before the first hash and between chunks.
- Search bounds are checked as safe integers, including the final nonce, so the search cannot silently cross JavaScript's exact-integer boundary.
- The async miner uses the same domain-separated double-SHA-256 header preimage as the synchronous reference miner. It does not alter block hashes, targets, consensus votes, or Genesis.
- Retarget arithmetic now rejects non-BigInt values, zero/negative/out-of-range targets, and inverted target bounds before arithmetic.\n- A strict external-miner job contract now binds chain ID, height, parent hash, Merkle root, timestamp, locally derived target, expiry, and a domain-separated job ID.\n- Submission verification accepts only a job ID and safe-integer nonce, rechecks the current local tip and locally derived target, verifies PoW independently, and returns a deterministic submission ID for receiver-side deduplication. Hostile accessors, symbol fields, unknown fields, stale jobs, expired jobs, cross-chain reuse, and target downgrades are rejected.
- Hybrid node block assembly uses the cooperative async sealing path. Testnet remains on its existing non-PoW path.

## External miner job contract\n\nThe new \\`node/mining-job-contract.js\\` module is a pure reference verifier, not a live P2P service. The local node must derive \\`expectedTarget\\` from its validated ancestor history before issuing a job. The job fixes the block timestamp and transaction/evidence Merkle root; an external miner returns only \\`{ jobId, nonce }\\`. The receiver must rebuild the candidate block locally and run the normal full block and consensus validation.\n\nThe deterministic \\`submissionId\\` allows a future receiver to deduplicate repeated submissions, but this PR does not include a persistent replay cache, rate limiter, authenticated P2P message, job broadcast, or external-miner listener. A repeated valid solution for the same job is therefore not made single-use by this helper alone.\n\n## Security properties and limits

- The target remains derived from the parent chain and configured Genesis values; a miner cannot choose an easier target.
- Work remains bound to chain ID, height, parent hash, Merkle root, timestamp, target, and nonce.
- A valid PoW result is only a candidate block. It does not grant authority to sign proposals, prevotes, precommits, or commit certificates.
- This change does not prevent hash-power concentration, Sybil identities, pool concentration, or selfish-mining strategies.
- Cooperative yielding protects node responsiveness; it does not make CPU mining fast or energy efficient.
- The current proposer still assembles and mines its own block. A permissionless external miner job/submission protocol is not implemented here.
- Live node assembly passes a node-lifecycle AbortSignal to the cooperative miner. Stopping or closing the node cancels the active search; a later restart creates a fresh signal. Round-change cancellation and stale-job replacement remain unimplemented.
- No reward, issuance, fee, stake, Genesis, Testnet, Mainnet, quorum, or validator policy is changed.

## Required next stages before independent mining

1. Define a versioned, chain-bound mining job containing parent hash, height, transaction/evidence commitments, timestamp policy, expected target, expiry, and job ID.
2. Define a bounded submission endpoint or P2P message for nonce/work only. The receiver must reconstruct the committed header and independently verify the target and PoW; it must never trust a miner-supplied target or claimed work hash.
3. Prevent stale-job acceptance after parent/height changes and reject replay across chain IDs or job IDs.
4. Separate block production from validator authority: miners may submit candidates, while only the existing consensus proposer/validators can propose and certify under the unchanged PoS rules.
5. Add adversarial tests for stale jobs, altered parent/merkle/timestamp, target downgrade, replay, duplicate submissions, job expiry, malformed numeric fields, and proposer/validator separation.
6. Benchmark CPU, memory, event-loop delay, and propagation under realistic difficulty before setting any Mainnet retarget window or block-time parameters.

## Release gate

Do not enable independent mining or select Mainnet difficulty/economic parameters until the P2P job protocol, stale-work policy, anti-abuse limits, benchmark evidence, and an independent security review are complete.
