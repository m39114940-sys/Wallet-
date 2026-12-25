# B18 — Storage crash recovery and consistency (P0-04)

This document states the storage recovery properties implemented for P0-04.

## Crash-safe writes

Durable state is written through `atomicWriteFile` (see `node/atomic-store-file.js`):
a temp file is fully written and fsynced, renamed over the target, then the
parent directory is fsynced. `node/storage-recovery.js` adds `readCrashSafeJson`
and `writeCrashSafeJson` for typed, fail-closed JSON state.

## External anchor

`ExternalAnchor` records the last committed height and hash in a file outside
the data directory (or in memory for tests). `assertNotRolledBack` refuses a
restore or state that is below the anchored height or has a different hash.

## Backup and restore

`createBackup(sourceDir, destinationDir)` copies a data directory and writes
`backup-manifest.json` with SHA-256 hashes. `restoreBackup(sourceDir, targetDir)`
validates the snapshot, keeps a timestamped `*.pre-restore-*` copy of the
target, replaces it, and validates again.

## I/O failures

Filesystem calls can be injected through `createInjectedFs`. ENOSPC and EIO
are surfaced as `STORAGE_IO_ERROR` while the previous committed file remains
unchanged.

## Reconciliation

`reconcileStorageAndLedger(before, after)` compares storage and ledger state
and reports mismatches. Callers can assert exact equality of balances, block
heights, and applied-reward counts.

## Wired stores

The following stores now use the shared atomic helpers and have truncation and
restart recovery tests:
- `node/mining-lease-store.js` (`DurableMiningLeaseStore`)
- `node/signer-evidence-file-store.js` (`FileEvidenceStore`)
- `node/validator-signer-journal.js` (`ValidatorSignerJournal`)
- `node/consensus-finality.js` (`FinalityTracker` checkpoint persistence)
- `node/atomic-store-file.js` (shared atomic write and validation helpers)

## What is NOT protected yet

- True multi-process atomic directory replacement beyond rename and fsync.
- Hardware failure recovery beyond the documented quiesce/backup flow.