# Per-signature Witness operation ledger (schema proposal)

Date: 2026-12-12  
Status: **schema proposal only; not wired to service/client/signer; not production-ready**  
Depends on: `001_witness_operation_ledger.sql`, the signed-receipt protocol, and the independent 3-of-4 authority profile.

## 1. Why this is separate

Migration 001 protects validator enrollment and monotonically advancing Witness journal generations. It does not reserve each consensus signature before key use. This migration adds a distinct ledger for each exact consensus signing tuple.

The signer journal currently identifies a tuple by chain, validator, height, round, and operation (`proposal`, `prevote`, or `precommit`). The database therefore enforces uniqueness on that same tuple. A caller cannot bypass anti-equivocation by generating a second operation ID for the same tuple.

## 2. State machine

| Phase | Meaning | May call private key? | Allowed next phase |
|---|---|---:|---|
| `INTENT_PENDING` | Request ID and exact request/message digests reserved | No | `INTENT_COMMITTED` or `REJECTED` |
| `INTENT_COMMITTED` | Durable, authority-signed intent receipt committed | Yes, only after signer verifies 3 distinct authorities | `COMMITTED` |
| `COMMITTED` | Exact 64-byte Ed25519 signature and signed result receipt durably stored | Already called | Terminal |
| `REJECTED` | Request rejected before intent was committed | No | Terminal |

**Critical recovery rule:** an `INTENT_COMMITTED` operation with an unknown key-provider outcome is unresolved. It must remain unresolved and keep the signer faulted. It must not be changed to `REJECTED`, retried with a new ID, or blindly invoke the key again. The signer may only recover by resolving the exact same operation ID and following a separately reviewed safe key-provider recovery procedure.

## 3. Database invariants in migration 002

- 256-bit caller-generated operation ID, represented as 64 lowercase hex characters.
- Unique operation ID per validator.
- Unique consensus tuple `(chain, validator, height, round, operation)`, even if a caller changes operation ID.
- Foreign key to an enrolled Witness validator record.
- Signer-instance identity and current fence epoch checked against the validator row on insert/update.
- Immutable operation identity, request digest, message digest, consensus tuple, and fence.
- Only the explicit state transitions above are accepted.
- A committed result requires an exact 64-byte signature and object-shaped intent/result receipts.
- An intent/result/rejection audit event must match the operation's phase, request digest, and fence.
- Deferred constraint trigger requires the matching audit row to exist before the transaction commits.
- Reservation, intent, result, and rejection audit events are required to match each durable phase at transaction commit. Audit rows are append-only; operation rows cannot be deleted.

The migration is intentionally independent of Migration 001's generic enrollment/advance operation table. Do not overload that table to represent signature lifecycle.

## 4. Required transaction and lock order

Every transaction must use the same lock order to avoid deadlocks:

1. For every operation (INSERT and UPDATE), the adapter first locks `witness_validator_state` for the validator with `SELECT ... FOR UPDATE`.
2. Only after that lock is held may it insert or update the signing-operation row, then insert the matching audit row.
3. Run every adapter transaction at SERIALIZABLE isolation; concurrent fence/revocation changes must cause a serialization failure or be detected before commit. Retry only the same operation ID and digest.

PostgreSQL acquires the target operation-row lock before executing a row-level UPDATE trigger. Therefore the UPDATE trigger intentionally performs a non-locking read of validator state; the adapter's earlier validator-row lock preserves the validator→operation→audit order and serializes against revocation.
4. Insert the corresponding audit row in the same transaction.
5. Commit atomically.

The adapter must use serializable transactions (or an independently reviewed equivalent) and handle serialization retries using the same operation ID and digest. The INSERT trigger additionally locks and validates the validator row. The UPDATE trigger deliberately does not acquire that lock because the operation row is already locked by PostgreSQL; it relies on the adapter having locked validator state first. SERIALIZABLE isolation and explicit adapter-side state validation are mandatory.

### Reserve and commit intent

- Validate strict envelope and caller-supplied operation ID.
- Compute canonical request digest and exact signing-message digest.
- Insert `INTENT_PENDING` and append a matching `RESERVED` audit event in the same transaction; duplicate exact request returns the existing operation, while same ID/different digest or same consensus tuple/different digest is rejected.
- Commit `INTENT_COMMITTED`, signed intent receipt, and `INTENT_COMMITTED` audit event atomically.
- Signer verifies matching 3-of-4 authority signatures against its pinned authority set before key use.

### Commit signature result

- Invoke the private-key provider only after intent quorum verification.
- Verify the returned signature locally against the expected validator public key and exact message.
- Commit the exact signature bytes, signed result receipt, `COMMITTED` phase, and `RESULT_COMMITTED` audit event atomically.
- Return the signature only after authoritative durable commit and matching 3-of-4 result receipts are verified.
- If the response is lost, query the exact operation ID from the authoritative writable consistency domain. Never infer `NOT_FOUND` from an asynchronous replica.

## 5. Database privilege boundary

The runtime adapter role must be a dedicated non-owner role. It must not own either table or any trigger function, and must not have privileges to:

- `ALTER`, `DROP`, or `TRUNCATE` either table;
- disable or replace triggers;
- create or replace functions in the schema;
- change migration history or assume the migration-owner role.

Grant only the minimum `SELECT`, `INSERT`, and column-scoped `UPDATE` privileges required by the reviewed adapter. Keep migration ownership separate from runtime credentials. Audit privileged role changes and database administrative access outside the database itself. PostgreSQL superusers and cloud-account administrators remain trusted infrastructure principals; database triggers cannot defend against them.

## 6. Important boundaries

This schema does not:
- implement PostgreSQL connection pooling, transaction adapter, migrations runner, or IAM roles;
- implement reserve/resolve/commit HTTPS routes;
- add operation ID generation or persistence to the signer journal;
- install a mandatory guard into every `signOne()` path;
- create independent authority operators or HSM keys;
- implement JCS canonicalization or authority signature verification;
- prove PostgreSQL parser/runtime correctness, failover durability, or backup/restore safety.

A database owner/superuser can bypass ordinary trigger protections. Independent authority keys, quorum verification in the signer, external checkpoints, restricted runtime roles, and independent operations remain mandatory.

## 7. Required tests before any deployment

- Apply migrations 001 and 002 to a clean supported PostgreSQL version.
- Verify migration rollback on failure and repeatable deployment behavior.
- Concurrent same-ID/same-digest reserve returns one operation.
- Same ID/different digest is permanently rejected.
- Same consensus tuple/different ID/digest is rejected.
- Non-enrolled, revoked, wrong-instance, stale-fence inserts and updates fail.
- Invalid phase skips, terminal mutation, signature replacement, and row deletion fail.
- A phase transition without its matching audit row fails at commit.
- Audit mismatch in operation ID, digest, event type, or fence fails.
- Crash before/after each transaction commit; lost responses; process restart; failover; stale replica; backup/restore.
- Prove fewer than three matching authority signatures never invokes the key provider.
- Prove no signature is returned before durable result commit and result quorum verification.

## 8. Release gate

Keep PR #218 Draft and Issue #206 open. Do not deploy this migration to the selected AWS RDS target yet. Do not enable production signing or merge to `main` based on schema-only evidence. Required next work is the PostgreSQL adapter, signed authority receipt verification, HTTP reserve/resolve/commit API, mandatory signer integration, exact-head CI, PostgreSQL fault-injection tests, and independent security review.


## Adapter implementation status (partial)

`node/witness-postgres-signing-ledger.js` now provides a pg-compatible,
injected-pool adapter for reserve, commit-intent, commit-result, and status
operations. It requires caller-supplied operation IDs, a signed-receipt quorum
verifier, and a validator-signature verifier. It uses SERIALIZABLE transactions
and locks validator state before the per-signature operation row. A lost COMMIT
acknowledgement returns an explicit unknown-outcome error; callers must resolve
the same operation ID and must not create a replacement ID.

The companion tests exercise transaction orchestration with a fake pool only.
No live PostgreSQL migration application, SQL trigger execution, concurrency,
crash recovery, failover, or backup/restore test has been completed. The
adapter is not yet wired to the HTTPS service, remote client, CLI, or
`ValidatorSignerJournal.signOne()`. It must not be treated as an active signing
guard.


## Status resolution and retry safety

The adapter's status lookup uses a READ COMMITTED transaction and locks the
validator-state row before reading the operation row. This is intended to wait
behind in-flight adapter transactions that already hold the validator lock.
A NOT_FOUND response still does **not** authorize a replacement operation ID,
a signature, or any key invocation. It permits only an exact reservation retry
with the same caller-supplied operation ID and identical request/message
digests. Every operation mutation must continue to use that same ID; a
committed INTENT with unknown signer outcome remains unresolved and blocks
signing. This lock-barrier behavior has only fake-pool orchestration tests so
far and still requires PostgreSQL concurrency and failure-injection proof.
