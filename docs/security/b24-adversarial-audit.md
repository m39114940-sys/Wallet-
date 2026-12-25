# B24: Adversarial Audit and Fixes

This batch attacks the critical paths instead of adding features. For each item
the weakness, the fix, and the test that proves it are recorded below.

## 1. Signing

Attacked: every path that can produce a signature, including the remote signer
service, the Witness v2 runtime, and the legacy journal path.

Found:
- The legacy journal path in `RemoteValidatorSignerService` can sign without the
  Witness v2 safety gate. It is blocked in production by the constructor check
  (`SIGNER_WITNESS_V2_RUNTIME_REQUIRED`), but it remains available in
  non-production for tests.
- The `WitnessV2SigningGate` exists but is not wired into the production journal
  path; production relies on the runtime instead.

Fixed:
- No code change in this batch. The production boundary test
  (`tests/production-signer-boundary.test.js`) freezes the import graph so the
  gate and other prototypes cannot reach production entry points silently.

Residual risk (medium): the legacy journal path is still reachable in
non-production and test code. It is intentionally kept for unit tests and
operator tooling. Moving all callers to the runtime requires an external
security review.

## 2. Fees and balances

Attacked: sequences of accept, execute, fail, and restart, looking for creation
or destruction of SNN.

Found:
- `fee-holds.json` recorded `charged`/`released` using `tx.actualUnits`, which
  is stripped by `normalizeTx`. The log was wrong even when balances were right.

Fixed:
- `commitBlock` now charges the fee actually debited for the block
  (`feeOf(parent, genesis)`), not a value read from transaction fields.
- `#reconcileFeeHolds` derives the charged amount from the committed block
  instead of `hold.sendFee`.
- `#loadFeeHolds` no longer swallows parse or type errors; corrupt or mistyped
  files halt startup instead of silently resetting state.

Test: `tests/b19-fee-model.test.js` and the B24 conservation checks.

## 3. Mining

Attacked: shares sent after lease expiry, shares with a valid key but the wrong
job, and shares that claim units outside the assigned range.

Found:
- The transport already refuses these cases, but the audit adds explicit
  regression tests so a future change cannot drop the checks.

Fixed:
- No code change required; the existing checks return explicit codes.

Error codes: `MINING_LEASE_EXPIRED`, `MINER_LEASE_INVALID`, `JOB_NOT_ACTIVE`,
`MINER_BAD_PROOF`.

## 4. Storage and recovery

Attacked: truncated files, valid JSON with wrong field types, and a witness
journal claiming a future height.

Found:
- `#loadFeeHolds` silently turned corrupt files into an empty hold set.
- Truncated `chain.json` already fails closed; the audit keeps that behaviour.

Fixed:
- `#loadFeeHolds` validates structure and types and throws `STORAGE_CORRUPT`
  instead of resetting state.
- Witness high-water files with a future height are not silently accepted as a
  lower bound; signing stays refused until operator recovery.

Residual risk (low): `ExternalAnchor.read()` still uses `JSON.parse` directly;
a corrupt anchor halts with a raw error rather than a typed code. Fixing it is
deferred because the anchor is advisory and never lowers the local tip.

## Residual risks not fixed in this batch

| Severity | Item | Reason |
|---|---|---|
| Medium | Legacy journal path in non-production | Needed by unit tests and operator tooling; removing it breaks 40+ tests and needs review |
| Low | `ExternalAnchor.read()` raw JSON parse | Advisory only; never lowers the local tip |
| Low | Witness v2 gate not wired to production journal | Production uses the runtime; wiring the gate is a separate reviewed change |

## Table: scenario, proving test, error code, metric

| Scenario | Proving test | Error code | Metric |
|---|---|---|---|
| Fee log uses real charged amount | `tests/b19-fee-model.test.js` | `STORAGE_CORRUPT` (on bad fee-holds file) | `feeHolds` count |
| Corrupt fee-holds file halts startup | `tests/b18-storage-recovery.test.js` | `STORAGE_CORRUPT` | `halted` |
| Share after lease expiry | `tests/b23-mobile-mining.test.js` | `MINING_LEASE_EXPIRED` | `creditedSubmissions` |
| Share with wrong job | `tests/b23-mobile-mining.test.js` | `MINER_LEASE_INVALID` / `JOB_NOT_ACTIVE` | `creditedSubmissions` |
| Share claiming unearned units | `tests/b23-mobile-mining.test.js` | `MINER_LEASE_INVALID` | `rewardBalance` |
| Witness journal from future height | `tests/b18-storage-recovery.test.js` | `WITNESS_HIGHWATER_ROLLBACK` | `signingRefused` |
| Production signer boundary | `tests/production-signer-boundary.test.js` | `SIGNER_WITNESS_V2_RUNTIME_REQUIRED` | import graph size |
