# B28 — Reward Security and DDoS Hardening for P2P Mining

## What this batch adds
- `node/reward-security.js`: reward ledger, audit trail, fair work accounting, per-peer quota, cheap message checks, backpressure queue.
- Tests: `tests/b28-reward-security.test.js` (9 behavior tests, one per numbered item).

## Where each rule runs
- Miner identity binding: `node/hybrid-mining-transport.js`, `submitShare()` checks `job.minerId !== minerId`.
- At-most-once payout: `node/hybrid-mining-transport.js`, `submitShare()` calls `RewardLedger.creditOnce()` from `node/reward-security.js`.
- Public audit trail: `node/hybrid-mining-transport.js`, `submitShare()` calls `RewardAuditTrail.append()` from `node/reward-security.js`.
- Replaced job rule: `node/hybrid-mining-transport.js`, `submitShare()` rejects stale head with `HYBRID_TRANSPORT_STALE_HEAD` before credit.
- Fair work accounting: `node/hybrid-mining-transport.js`, `submitShare()` calls `FairWorkAccountant.validateShare()` and `recordShare()` from `node/reward-security.js`.
- Per-peer quota: `node/hybrid-mining-transport.js`, `issueJob()` and `submitShare()` call `MiningPeerQuota` from `node/reward-security.js`.
- Cheap message checks: `node/hybrid-mining-transport.js`, `issueJob()` and `submitShare()` call `MiningMessageValidator.cheapCheck()` from `node/reward-security.js`.
- Backpressure: `node/hybrid-mining-transport.js`, `submitShare()` calls `MiningShareQueue.submit()` then `drain()` with the credit/audit handler from `node/reward-security.js`.
- Library-only helpers (not wired to transport): none; all classes above are used by `HybridPeerTransport`.

## Durable reward storage (item 11)
When no explicit path is given, `HybridPeerTransport` derives `reward-ledger.json` and `reward-audit.json` from the data directory next to `submissionStorePath` (or the transport storage path), and writes them crash-safe with `writeCrashSafeJson` from `node/storage-recovery.js`. If there is no data directory at all, both stay in memory.

## Queue draining (item 10)
`submitShare()` submits the share to `MiningShareQueue`, then drains the queue in the same call with a handler that performs the ledger credit and audit append. `queued` returns to 0 after each successful share. The full-queue refusal remains for a genuinely full queue.

## Payout rule (item 4)
When honest work is proven for a job that was replaced (stale chain head), the share is refused with `HYBRID_TRANSPORT_STALE_HEAD` and is not credited. The miner bears the loss for that stale job. The same work, when submitted again under the replacement job and accepted, is credited to the replacement job only. No double payout occurs.

## Fairness rule (item 5 and 6)
- A share cannot claim more units than its nonce range proves (`FAIR_WORK_EXCESS_UNITS`).
- A nonce range must fit inside the job; a range that exceeds the job or leaves it impossible to complete is rejected (`FAIR_WORK_RANGE_GAP`).
- Each miner has a registered share of the job (nonce count). Over the window of a job, no miner may hold more than its registered share (`FAIR_WORK_OVER_SHARE`).
- A miner that does not complete its registered range is not credited for that job.
- Three miners with equal registered shares receive equal credits within the rounding rule. A miner sending 10 times faster cannot exceed its registered share.

## Quota table (item 7)
| Limit | Default | Code on exceed |
|---|---|---|
| Messages per second per peer | 10 | `MINING_QUOTA_MESSAGES_PER_SEC` |
| Jobs requested per peer | 4 | `MINING_QUOTA_JOBS_REQUESTED` |
| Shares per job per peer | 100 | `MINING_QUOTA_SHARES_PER_JOB` |
| Cooldown after exceed | 5000 ms | `MINING_PEER_COOLDOWN` |

## Audit trail format (item 3)
Each accepted share appends one record with: `seq`, `jobId`, `minerKeyFingerprint`, `nonceRange.start`, `nonceRange.count`, `unitsProven`, `creditGiven`, `timestamp`, `prevHash`, `hash`. Records form a hash chain. `verify()` detects missing, reordered or tampered records.

## Refusal codes
- `HYBRID_TRANSPORT_MINER_MISMATCH`: share miner does not match the registered miner for the job.
- `HYBRID_TRANSPORT_STALE_HEAD`: job was replaced by a newer chain head.
- `REWARD_SECURITY_DUPLICATE_CREDIT`: payout already recorded (at most once).
- `FAIR_WORK_EXCESS_UNITS`, `FAIR_WORK_RANGE_GAP`, `FAIR_WORK_OVER_SHARE`: fair work violations.
- `MINING_QUOTA_MESSAGES_PER_SEC`, `MINING_QUOTA_JOBS_REQUESTED`, `MINING_QUOTA_SHARES_PER_JOB`, `MINING_PEER_COOLDOWN`: quota violations.
- `MINING_MSG_TOO_LARGE`, `MINING_MSG_TOO_DEEP`, `MINING_MSG_UNKNOWN_FIELD`, `MINING_MSG_DUPLICATE_JOB_ID`: cheap message checks.
- `MINING_BACKPRESSURE_QUEUE_FULL`: accepted-share queue is full.

## Measured on this machine (not CI)
Machine: hostname `sngmk4yjpb`, Linux 4.19.0-gvisor x86_64.

- B28 item 8 flood: 10000 invalid messages refused in 91 ms (measured run).
- B28 item 9 backpressure: 100 accepted shares processed in 0 ms (measured run).

## Still open
- Real Android device adapters.
- Real device fleet validation.
