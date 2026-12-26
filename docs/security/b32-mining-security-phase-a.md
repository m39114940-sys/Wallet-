# B32: mining reward security and phone resource gating (Phase A)

## 1. What changed

- `node/reward-security.js`: `safeWriteJson` no longer swallows write errors. `RewardLedger.credit` and `RewardAuditTrail.append` persist before they commit in memory and revert the in-memory change if the save fails. The write is verified by reading it back. A failed save now stops the operation.
- `node/phone-resource-supervisor.js`: production mode no longer falls back to default device values. Mining cannot start without an injected, trusted `resourceAdapter`. Test mode keeps a default adapter for unit tests.
- `node/reward-security.js`: documented the uniqueness rules for nonce ranges and added overlap detection so the same work cannot be paid twice, while disjoint ranges and different miners remain valid.
- `tests/b32-mining-security-phase-a.test.js`: crash/restart/resubmit, overlap, job re-issue, and production gating tests.
- `docs/AUDIT-2026-12-17-gap-matrix.md` section 71 and `docs/README.md` updated. `docs/security/pre-production-review.md` appended.

No Genesis value, economic number, consensus rule, activation gate or Mainnet status changed.

## 2. Durable save and fail-closed reward guard

- A credit is persisted before it is considered recorded. If the save fails, the in-memory credit is removed and the error is thrown.
- An audit record is persisted before it is considered recorded. If the save fails, the record is removed and the error is thrown.
- Atomic write plus read-back verification prevent a torn write from being accepted.

## 3. Nonce range uniqueness rules

- Key format stays `${minerId}:${nonceStart}:${nonceCount}` and is not changed in this batch.
- A credit covers `[nonceStart, nonceStart + nonceCount)`.
- The same miner may not receive two credits with overlapping ranges, even across different or re-issued jobs.
- Disjoint ranges for the same miner are valid.
- Different miners may use the same range.
- Job re-issue with the same range is refused, which prevents work reuse.
- Overlapping ranges are refused as duplicate payout.

## 4. Share accept and reward payout path review

Reviewed `HybridPeerTransport.submitShare` end to end:

1. Peer quota and cheap message checks.
2. Submission-store deduplication.
3. Job, miner, chain, genesis and head checks.
4. Nonce range and units checks.
5. Signature verification when present.
6. Fair-work validation.
7. Mark job used and record the submission.
8. Enqueue, then drain: `RewardLedger.creditOnce`, then `RewardAuditTrail.append`.

Findings:

- The durable ledger and audit trail are now fail-closed on save errors.
- The submission store (`DurableShareStore`) still writes with `writeFileSync` and swallows errors; this is a residual risk and is not closed by this batch.
- `job.used` is set before the queue drain. If the drain fails after the submission is recorded, a retry can be blocked by the submission store even though no credit was recorded. This is a residual risk.
- The duplicate-share key does not include `jobId` or `units`. This is intentional to stop work reuse, and disjoint ranges remain valid.

## 5. Phone resource gating

- Production mode requires a real `resourceAdapter`. Default device values are never used as evidence.
- Test mode keeps a default adapter for unit tests.
- Mining stops when temperature reaches the stop state or battery is below the minimum and the device is not charging.
- Free memory, CPU load, battery level, charging state and thermal state are read from the adapter.

## 6. CI flake (issue #541)

- `tests/long-outage-load.test.js` passes on Node 24 in this environment (repeated runs).
- The reported failure was on ubuntu Node 22 and a hang on windows Node 22. Node 22 is not available here, so the root cause could not be reproduced or fixed safely.
- Status: not closed. No change was made to the test. Mainnet, Genesis, economics, consensus and activation remain untouched.