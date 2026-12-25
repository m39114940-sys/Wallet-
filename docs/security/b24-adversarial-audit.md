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

Fixed in B25: the legacy journal path now passes through the Witness v2
signing gate and is refused outside the test environment (fail closed). See
`docs/security/b25-residual-risks.md`.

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

Fixed in B25: `ExternalAnchor.read()` now validates structure and types and
throws a typed `STORAGE_CORRUPT` error. See `docs/security/b25-residual-risks.md`.

## Residual risks not fixed in this batch

All three residual risks from this batch were closed in B25. See
`docs/security/b25-residual-risks.md`.

| Severity | Item | Status |
|---|---|---|
| Medium | Legacy journal path in non-production | Closed in B25 |
| Low | `ExternalAnchor.read()` raw JSON parse | Closed in B25 |
| Low | Witness v2 gate not wired to production journal | Closed in B25 |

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
