# Witness authority-local PostgreSQL adapter contract

Date: 2026-12-13  
Status: implementation contract; not a runtime implementation or deployment approval.  
Target schema: migration 004.

## 1. Separate local authority from signer quorum

The authority adapter owns exactly one authority database. It must not import or call the signer-side quorum coordinator, and it must not use the legacy `witness_signing_operations` tables. The signer, not an authority, combines three independently signed authority receipts.

The adapter must expose only these operations:

- `reserve(input)`
- `commitIntent(input)`
- `commitResult(input)`
- `status(input)`

No generic SQL escape hatch or caller-selected authority ID is permitted.

## 2. Database and identity binding

Construction requires a PostgreSQL Pool connected to the writable primary and a configured expected authority ID, key ID, authority-set version, signer instance ID, and receipt-signing key identity.

Before serving requests, the adapter must read exactly one row from `witness_local_authority_identity` and compare all configured public identity fields. The signing key must be checked by deriving its public key and matching it to a pinned authority registry entry for that authority ID/key ID/version. The adapter must fail closed on missing, duplicate, stale, or mismatched identity.

The singleton identity row is not mutable by the runtime role. Authority identity rotation is an offline, audited operator procedure, not an API operation.

The runtime role must not own tables or functions and must not have DDL, TRIGGER, REFERENCES, DELETE, TRUNCATE, or identity-row UPDATE privileges. Migration ownership and runtime access are separate. PostgreSQL superuser/database-owner compromise remains inside the authority's failure domain and must be tolerated by the independent 3-of-4 quorum model.

## 3. Transaction and lock contract

Every mutating operation runs in one transaction against the authoritative writable primary. Lock order is fixed:

1. `SELECT ... FROM witness_local_journal_head ... FOR UPDATE`.
2. Read/lock the operation row, if it exists.
3. Insert or transition the operation row.
4. Append exactly one corresponding audit row.
5. For INTENT/RESULT only, update head generation, journal digest, and audit sequence exactly once.
6. Commit.

Never acquire the operation row before the head row. Do not use a read replica for mutation or for a definitive NOT_FOUND status.

The adapter must preserve the database triggers' deferred constraints: operation, audit, and head changes must be mutually consistent at COMMIT. A transaction error means no receipt may be returned.

## 4. Stable operation identity and retries

Validate a lowercase 64-hex-character operation ID and 32-byte request/message digests before opening a transaction. The request digest must be calculated over the protocol's canonical request bytes by the trusted caller or a shared canonicalization function; it must not be accepted as an unverified substitute for those bytes.

- Same operation ID + same immutable request: return/recover the existing phase idempotently.
- Same operation ID + different digest or immutable fields: reject.
- Same validator/height/round/type + different operation ID: reject.
- A timeout or lost COMMIT acknowledgement is UNKNOWN, not rejection or absence.
- Resolve UNKNOWN using a fresh connection to the writable primary and the same operation ID. Never mint a replacement ID.
- If the primary cannot establish an authoritative result, quarantine/fail closed.

## 5. Phase semantics

- RESERVE creates only RESERVED state and its RESERVED audit event. It does not advance generation or journal digest.
- COMMIT INTENT advances generation and audit sequence once, stores the exact canonical intent receipt payload in the same transaction, and returns it only after COMMIT.
- COMMIT RESULT requires the prior intent, validates the signature/result binding, advances generation and audit sequence once, stores the exact canonical result receipt payload, and returns it only after COMMIT.
- REJECTED is terminal and must not be used to reinterpret an ambiguous database commit as a business rejection.
- Terminal rows and their receipt payloads are immutable. Retries must return the exact stored payload, not reconstruct a new transition.

The precise journal-digest transition function and canonical receipt payload projection must be shared with the existing receipt verifier and fixed by test vectors before code is written. Do not invent a second serialization or hash convention.

## 6. Receipt signing boundary

The adapter commits the receipt payload first. Only after a successful commit may the authority signing service sign the exact persisted payload bytes. If the process crashes after commit and before returning the signature, recovery reads the same payload by operation ID and re-signs those exact bytes. No new sequence, generation, operation ID, or payload may be allocated for that retry.

The private-key provider must enforce owner/fence epoch and operation-ID idempotency at the key boundary. Metadata checks in JavaScript are not a substitute for hardware/provider-enforced fencing.

## 7. Required test gates

### PostgreSQL integration
- Run migrations 001–004 on the minimum supported PostgreSQL version.
- Verify trigger creation and deferred trigger behavior on COMMIT.
- Test clean initialization and explicit, reviewed backfill.
- Exercise concurrent same-ID and same-consensus-tuple reservations.
- Exercise concurrent intent/result transitions and assert one generation/audit advance.
- Test rollback, process crash, lost COMMIT acknowledgement, reconnect, and restart recovery.
- Test runtime-role privilege denials for identity mutation, DDL, trigger changes, DELETE, TRUNCATE, and audit mutation.
- Test primary-only status and fail-closed replica behavior.

### Independent authority acceptance
- Four independent PostgreSQL instances/data directories, credentials, service processes, operator domains, and signing keys.
- 3 distinct matching receipts succeed; 2 do not.
- Duplicate authority identity does not count twice.
- A conflicting valid fourth receipt halts signing rather than being ignored.
- Compromise of one authority's database/key cannot forge three distinct authority receipts.
- Stale authority-set version, stale backup restore, and rollback checkpoint mismatch quarantine the affected authority.

## 8. Non-goals and release gate

This contract does not authorize changes to Genesis, consensus, economics, Testnet/Mainnet activation, or real-funds handling. Do not switch the validator signer to this adapter until all local PostgreSQL tests, four-instance acceptance tests, key-boundary fencing, ownership transfer, and independent security review pass.
