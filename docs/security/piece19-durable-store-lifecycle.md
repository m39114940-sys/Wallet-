# Durable-store lifecycle (Piece 19, roadmap 2.4 remainder)

Date: 2026-12-26. Scope: local storage and node wiring only. No consensus,
Genesis, fee-ratio or exposure rules changed.

## Budgets

Each durable store now has an explicit entry and byte budget. `ChainNode`
validates the flat options in its constructor before genesis or storage work.
The CLI also validates the matching flags before it reads the Genesis file.
Defaults keep the existing limits: transition and settlement logs 1,000,000
entries / 16 MiB; mempool 5,000 entries / 8 MiB; witness 1,000,000 entries /
1 MiB; admission ledger and mining lease 1,000,000 entries / 64 MiB; evidence
1,000,000 records / 16 MiB. Live mempool bytes still have the existing 64 MiB
hard limit.

Refusal codes: `TX_LOG_BUDGET_EXCEEDED`, `SETTLEMENT_LOG_BUDGET_EXCEEDED`,
`MEMPOOL_FULL`, `MEMPOOL_BYTES_FULL`, `WITNESS_HIGHWATER_BUDGET_EXCEEDED`,
`ADMISSION_LEDGER_CAPACITY_EXCEEDED`, `ADMISSION_LEDGER_TOO_LARGE`,
`MINING_LEASE_STORE_FULL`, `MINING_LEASE_LEDGER_TOO_LARGE`,
`EVIDENCE_STORE_RECORD_BUDGET_EXCEEDED`, `EVIDENCE_STORE_TOO_LARGE`.

The bounded startup integrity line now also reports current `entries=` and
`bytes=` usage for witness, admission ledger, transition log, settlement log
and mempool. Lease mode reports the same fields for the lease store.

## Sealed audit segments

Terminal transition histories (`Committed`, `Rejected`, `Expired`, `Cancelled`)
and settlement records with those outcomes older than
`auditRetentionDepth` can be sealed. A transition is sealed only when its whole
history is older than the cutoff, so a compacted transaction still answers
"what happened to this tx" from the sealed segments plus the live log. Records
inside the retention window are never removed. The default retention depth is
`0` (compaction off). `ChainNode.compactTxStores()` and the startup setting
`auditRetentionDepth` run compaction.

Each segment is a JSON manifest file under `<store>.segments/` written with
the Piece 16 atomic helper and its own identity-bound high-water sidecar. The
manifest stores the store name, store identity, ordinal, record count,
first/last sequence, first/last height, previous head, running SHA-256 chain
head and a deterministic segment id bound to all of those fields. A separate
head anchor detects missing or rolled-back newest segments. Piece 19 Part C
compresses only the segment entries with deterministic gzip (`level=9`) encoded
as base64, plus an entries hash. The writer verifies the decode and hash on
seal, and the reader verifies the same round-trip hash before accepting the
segment; a bad payload refuses startup. Legacy uncompressed segment files stay
readable. The live log is never compressed.

Compaction order: write sealed segment, verify it on read, write segment head,
then rewrite the live snapshot and its sidecar. Recovery accepts the old live
state, completes a seal that was written before the live rewrite, or accepts a
rewritten live file whose hash matches the rebuilt pre-compaction document.
Anything else refuses startup.

Corruption refusal codes use the stable prefix `TX_LOG_SEGMENT_*` or
`SETTLEMENT_LOG_SEGMENT_*` with suffixes `CORRUPT`, `CORRUPT_JSON`,
`CORRUPT_SEQUENCE`, `CORRUPT_CHAIN`, `HASH_MISMATCH`, `ID_MISMATCH`,
`IDENTITY_MISMATCH`, `ROLLBACK`, `STATE_MISSING`, `TOO_LARGE`, `UNSAFE_FILE`,
`READ_FAILED` and `WRITE_FAILED`. Compressed payload decode failures and
entries-hash mismatches use the same `CORRUPT` and `HASH_MISMATCH` codes.

## Read API

`TxTransitionLog.historyStream(txId, {limit})` and
`TxSettlementLog.historyStream(txId, {limit})` stream entries in sequence order
from all sealed segments plus the live log, capped at `limit` (default 10,000).
`history()` returns the same bounded array. `ChainNode.transactionHistory()`
returns both histories; `transactionHistoryStream()` yields tagged entries.

## Operator notes

Operators must now choose `auditRetentionDepth`: a small depth seals more data
sooner, while a large depth keeps more records in the live snapshot and its
budget. They must also choose disk budgets large enough for the live snapshot
and audit segments together. Sealed segments are never deleted automatically,
so disk planning must include their retained size. Compaction is manual or
startup-time; runtime automatic rotation is not implemented.

Out of scope: automatic deletion of old sealed segments, runtime background
compaction, segment encryption, and changes to consensus, Genesis, fee ratios
or exposure rules.

## Test harness note

The long-outage integration test keeps state-driven polling and adds a restart
fallback from the same durable data directory if a resumed process leaves its
peer sync timer waiting. No production security limit was changed.
