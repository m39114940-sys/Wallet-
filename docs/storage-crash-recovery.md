# Storage Crash Recovery and Unified Transaction Lifecycle (B102)

## Storage recovery
- `node/durable-transaction-store.js` persists transaction state with `writeCrashSafeJson` (atomic temp + rename).
- On load, a corrupt main file falls back to `.bak`; if no valid backup, it throws `TX_STORE_CORRUPT`.
- Recovery is idempotent: loading the same state twice yields the same result.

## Unified transaction lifecycle
States: `created` -> `signed` -> `submitted` -> `accepted` -> `confirmed`, plus terminal `failed` and `dropped`.
- Only allowed transitions are accepted; illegal and terminal transitions throw.
- A confirmed transaction cannot be submitted again, which prevents double payment after restart.

## Crash scenario
- A partial/truncated file is detected and not loaded as valid state.
- A transaction recorded as submitted survives restart.
- A transaction recorded as confirmed is not re-paid after restart.

## Limits
- Storage IO errors (ENOSPC, EACCES) propagate as explicit errors; no infinite retry.