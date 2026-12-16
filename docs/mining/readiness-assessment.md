# Mining implementation readiness assessment

**Scope:** implementation coverage of the current PoW V1 mining path and its optional external-miner adapter.  
**Assessment date:** 2026-12-16.  
**Status:** 80/100 implementation points; this is not an 80% Mainnet-readiness or security guarantee.

## Scored implementation checklist

| Area | Points | Evidence / boundary |
|---|---:|---|
| Deterministic PoW V1 header hashing and local target validation | 10/10 | `chain/pow.js`; block validation derives the expected target from chain rules. |
| Ancestor-derived difficulty retarget with bounded adjustment | 10/10 | `chain/core.js` and `chain/pow.js`; retarget input comes from chain history, adjustment clamped to a factor of four per window. |
| Cooperative mining, bounded CPU chunks, event-loop yielding and cancellation | 10/10 | `mineAsync` and `tests/pow-async.test.js`. |
| External provider isolation, immutable job, local proof recheck and local fallback | 10/10 | `node/external-mining-provider.js`, `node/mining-job-contract.js`, proposer integration. |
| Separate HTTPS miner transport with bounded requests, timeouts and rate limiting | 10/10 | `node/external-miner-https-transport.js` and transport integration tests. |
| Durable node-local replay journal and storage lock | 10/10 | `node/mining-submission-store.js`, `node/storage-lock.js`, restart/corruption tests. |
| Reference external miner client with TLS verification, job validation and cancellation | 10/10 | `node/external-miner-client.js` and end-to-end HTTPS tests. |
| Disjoint nonce lanes for multiple workers on one job | 10/10 | `nonceStride`, `workerId`/`workerCount`, lane and two-worker HTTPS tests in PR #313. |
| **Total** | **80/80** | Current single-proposer mining-engine scope. |

## Remaining 20 points

| Area | Points | Required evidence |
|---|---:|---|
| Cross-proposer job ownership and replay coordination | 8 | Independent proposer replicas must not both treat a local acceptance as globally single-use; partition/reconnect and race tests are required. |
| Miner identity, Sybil resistance and abuse controls | 6 | A defensible optional identity/quotas model, anti-eclipse/DoS analysis, and tests that do not turn one operator into a central authority. |
| Real-device performance and energy validation | 6 | Measured hashes/second, thermal throttling, battery use, memory and sustained operation on low-end Android devices and ordinary servers. |
| **Total remaining** | **20** | |

## Important exclusions

- The score does not claim the network has globally coordinated mining or global replay protection.
- Per-IP rate limiting is an abuse throttle, not miner identity or Sybil resistance.
- A miner's HTTP success response means local durable acceptance only; it is not validator consensus finality.
- No mining reward, validator reward, fee, issuance, Genesis, active consensus, or Mainnet parameters are approved or changed by this work.
- The PoW V2 header-commitment prototype remains a separate inactive proposal and is not included in this V1 score.

## Verification gate

PR #313 adds nonce-lane implementation and tests. Its exact-head CI must pass before the change is treated as verified. A passing CI run still does not replace cross-replica testing or independent security review.
