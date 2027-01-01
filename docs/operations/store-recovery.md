# Durable store recovery

`node/store-recovery.js` recovers the node's durable JSON stores at startup or on demand. Every declared store is read, parsed, checked against its schema id, expected version and validator, and classified. A damaged file is quarantined and replaced from the newest valid generation. A required store with no valid generation fails closed.

## Genrations and integrity header

`node/store-generations.js` writes previous versions of a store as generation files:

- `<name>.bak` is the newest previous state.
- `<name>.bak.1`, `<name>.bak.2` are older states.

Every generation file starts with one JSON header line, then the exact payload bytes. The header carries the schema id, expected version, creation time, payload byte length and SHA-256 of the payload. Optional companion payloads (for example a high-water sidecar) are hashed and length-checked in the same header. `decodeGeneration` checks the length and hash before any JSON parse, so a truncated or damaged generation is detected first.

Rotation happens on successful saves of the chain store, peer reputation ledger, tx transition log, tx settlement log and mempool snapshot. Each generation write uses `node/atomic-store-file.js`.

## Report fields and status meanings

Each store returns `{ store, status, action, classification, quarantinePath, restoredFrom, errorCode }`.

Status:

- `ok` — the active file parsed and passed schema, version and validator checks.
- `missing` — the file is absent and the store is not required; nothing is written.
- `recovered` — the bad active file was quarantined and the newest valid generation was restored atomically.
- `deferred` — the file is bad and this run is configured to let the store's own loader decide (see below). Nothing was moved.
- `unrecoverable` — the file is bad and no valid generation exists, or read/quarantine/write failed. `errorCode` names the typed cause.

Action:

- `none` — no change.
- `restore` — quarantine (unless dry run) and restore.
- `quarantine` — the bad file was quarantined without a restore.
- `defer` — reported only; the store's own loader inspects the untouched file.
- `fail` — refused without moving the file (missing required store, unsafe file or failed quarantine).

Classification: `ok`, `missing`, `corrupt`, `truncated`, `wrong_schema`, `wrong_version`.

Error codes: `STORE_RECOVERY_NO_VALID_GENERATION`, `STORE_RECOVERY_REQUIRED_MISSING`, `STORE_RECOVERY_SCHEMA_MISMATCH`, `STORE_RECOVERY_VERSION_MISMATCH`, `STORE_RECOVERY_UNSAFE_FILE`, `STORE_RECOVERY_READ_FAILED`, `STORE_RECOVERY_WRITE_FAILED`, `STORE_RECOVERY_QUARANTINE_FAILED`, `STORE_RECOVERY_CONFIG_INVALID`. A deferred entry carries no error code; it names why recovery stepped back in `recoveryReason`.

`report.ok` is true when no required store failed. A required store is one whose file existed at declaration time (or that a caller marked `required: true`), so a fresh node still creates `chain.json` from genesis while an existing corrupt store with no generation stops startup.

## Deferral to a store's own loader

Two per-store options decide what recovery may do:

- `restoreFromGeneration` (default `true`): whether a bad active file may be replaced from a generation.
- `deferToLoader` on the recovery options (default `false`): when a required store is bad and no generation is available, report `deferred` instead of `unrecoverable`, and leave the file untouched.

`ChainNode.init()` runs recovery with `deferToLoader: true`, and only the chain store declares `restoreFromGeneration: true`. The peer reputation ledger, tx transition log, tx settlement log, mempool snapshot and fee holds declare `restoreFromGeneration: false`, because their loaders must refuse a rolled-back file (`MEMPOOL_ROLLBACK`, high-water mismatch and similar) instead of silently restoring an older snapshot. Those loaders keep their stable error codes and health metrics, the bad file stays where it is, and startup still stops. The operator CLI runs without deferral, so it reports and fails closed on its own.

## Startup and status

`ChainNode.init()` runs recovery after the storage lock is taken and before the chain store, tx logs and peer reputation ledger load. Every run logs one bounded `store-recovery:` line. On a required failure startup stops with the typed error code and releases the lock; a deferred store stops startup through its own loader's code instead.

`/status` exposes the last report under `storage.recovery` with paths reduced to file names. Metrics `snn_store_recovery_total{status,action}` and `snn_store_recovery_ok` are derived from `status()`.

## Operator CLI

```bash
node scripts/store-recovery.mjs --data-dir ./data
node scripts/store-recovery.mjs --data-dir ./data --dry-run --json
node scripts/store-recovery.mjs --data-dir ./data --quarantine-dir ./quarantine --now 1767225600000
npm run store-recovery -- --data-dir ./data
```

Options: `--data-dir` (required, must be an existing directory), `--dry-run` (classify and report, change nothing), `--quarantine-dir` (default: the data directory), `--json`, `--now <ms>` (fixed clock for quarantine names and report time).

Exit codes: 0 when healthy or recovered, 1 when a required store is unrecoverable, 2 on bad arguments.

## Quarantine handling

A bad file is moved to `<name>.corrupt-<ISO timestamp>` in the quarantine directory. The destination is created with an exclusive operation and a numeric suffix on collision, so a quarantine file is never overwritten. The original bytes are preserved for diagnosis. Inspect the file, then delete it when no longer needed or move it off the host. Quarantine files are not read by startup.

## Defaults and bounds

- `maxGenerations`: 3 (`<name>.bak`, `.bak.1`, `.bak.2`), validated range 1 to 8.
- `maxStoreBytes`: 64 MiB per store, validated range 1 KiB to 1 GiB; a declared store can set a lower bound.
- `maxHeaderBytes`: 64 KiB for the generation header line.
- Clock is injected (`now`), so quarantine names, report time and generation timestamps are deterministic in tests and the CLI `--now` path.

## Limits

- Active store files keep their existing JSON format, so the hash header applies to generation files. An active file is classified by strict JSON parse and validation.
- High-water sidecar stores restore the matching sidecar generation together with the payload; an older generation without its companion is skipped.
- Recovery does not reconstruct a store with no active file and no generation for required stores. It fails closed, or defers to that store's loader when `deferToLoader` is set.
- Only generation envelopes are restored. Plain JSON `.bak` backups written by pre-1.0.3 nodes are left to each store's own loader.
