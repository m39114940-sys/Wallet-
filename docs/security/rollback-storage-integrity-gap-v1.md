# Rollback and storage integrity (roadmap 1.3) — implemented scope and remaining gaps

Date: 2026-12-25

## Implemented in this change

Durable state is written through an exclusive sibling temp file, fully written,
fsynced, atomically renamed, then the parent directory is fsynced. A sidecar
high-water file records the store name, identity, monotonic sequence and the
SHA-256 of the exact state bytes. Startup refuses a corrupt, truncated, edited,
oversized, foreign-identity or rolled-back state file with a stable reason code.
A state that is exactly one record ahead of its sidecar is the crash window after
the state rename and before the sidecar rename; it is validated and only the
sidecar is advanced. No half-written state is accepted.

Stores covered:

- `node/witness-highwater-store.js` (witness high-water checkpoint)
- `node/durable-admission-replay-ledger.js` (P2P admission replay ledger)
- `node/mining-lease-store.js` (miner lease and submission store)
- `node/signer-evidence-file-store.js` (signer startup evidence)

`node/storage-integrity-report.js` emits one bounded startup line with only store
names, sequence numbers, current entry/byte usage and stable refusal codes (no
paths, keys or record data). `ChainNode` and `LeaseMinerChainNode` log this line
during startup. Piece 19 also adds explicit budgets and sealed audit segments
for the transition and settlement logs; see
`docs/security/piece19-durable-store-lifecycle.md`.

## Remaining 1.3 gaps (not claimed as solved)

1. **Independent external anchor is not implemented.** The design in
   `docs/storage-rollback-anchor-design.md` and
   `docs/security/p2p-admission-rollback-anchor-v1.md` remains design-only. It is
   blocked on the owner's anchor set (provider, credentials, threat model and
   deployment configuration). No remote monotonic service, TPM, secure element
   or operator-held external checkpoint is connected.
2. **Whole-directory restore is not detected locally.** The sidecar detects
   restoring an older state file while a newer sidecar survives, editing a file,
   or copying a state from another identity. If an attacker restores the state
   file and its sidecar together from the same old snapshot, the result is a
   valid older local state. Only an independently administered monotonic anchor
   can detect that.
3. **Witness authority high-water remains anchor-dependent.** 
   `node/witness-authority-highwater-store.js` delegates persistence and
   monotonic compare-and-set to an injected anchor. It is not backed by a
   deployed rollback-resistant provider in this repository.
4. **Anchor quorum floor / startup guard stay opt-in.** `AnchorQuorumStore` and
   `runStartupRollbackGuard` validate signed checkpoints and compare them with a
   persisted floor, but an operator checkpoint set is not provisioned by this
   change. Their existing append-only ledger format was not changed here.
5. **Platform boundary.** The lease store, anchor store and evidence file store
   remain POSIX-only and fail closed on platforms without the required file
   semantics. No Windows fallback is claimed.

## New refusal codes (main stores)

| Condition | Witness | Admission ledger | Lease store | Evidence store |
|---|---|---|---|---|
| Partial/truncated JSON | `WITNESS_HIGHWATER_CORRUPT_JSON` | `ADMISSION_LEDGER_PARTIAL_TAIL` | `MINING_LEASE_LEDGER_PARTIAL_TAIL` | `EVIDENCE_STORE_PARTIAL_TAIL` |
| Invalid JSON line | `WITNESS_HIGHWATER_CORRUPT_JSON` | `ADMISSION_LEDGER_CORRUPT_JSON` | `MINING_LEASE_LEDGER_CORRUPT_JSON` | `EVIDENCE_STORE_CORRUPT` |
| Wrong hash/checksum | `WITNESS_HIGHWATER_HASH_MISMATCH` | `ADMISSION_LEDGER_CORRUPT_HASH` | `MINING_LEASE_LEDGER_CORRUPT_HASH` | `EVIDENCE_STORE_HASH_MISMATCH` |
| Duplicate entry | `WITNESS_HIGHWATER_CORRUPT_JSON` (duplicate key) | `ADMISSION_LEDGER_DUPLICATE_NONCE` | `MINING_LEASE_LEDGER_CORRUPT_DUPLICATE` | `EVIDENCE_STORE_CORRUPT_DUPLICATE` |
| Oversized state | `WITNESS_HIGHWATER_TOO_LARGE` | `ADMISSION_LEDGER_TOO_LARGE` | `MINING_LEASE_LEDGER_TOO_LARGE` | `EVIDENCE_STORE_TOO_LARGE` |
| Old state / rollback | `WITNESS_HIGHWATER_ROLLBACK` | `ADMISSION_LEDGER_ROLLBACK` | `MINING_LEASE_STORE_ROLLBACK` | `EVIDENCE_STORE_ROLLBACK` |
| Foreign identity | `WITNESS_HIGHWATER_IDENTITY_MISMATCH` | `ADMISSION_LEDGER_IDENTITY_MISMATCH` | `MINING_LEASE_STORE_IDENTITY_MISMATCH` | `EVIDENCE_STORE_IDENTITY_MISMATCH` |
| Write failure | `WITNESS_HIGHWATER_WRITE_FAILED` | `ADMISSION_LEDGER_WRITE_FAILED` | `MINING_LEASE_STORE_WRITE_FAILED` | `EVIDENCE_STORE_WRITE_FAILED` |

`tests/rollback-storage-integrity.test.js` exercises atomic write failures,
old-but-valid files, edited sequences, foreign copies, truncated/corrupt bytes,
wrong hashes, duplicates, oversized files and the bounded startup report.
