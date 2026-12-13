# Witness source-integration gap review

Date: 2026-12-12  
Reviewed branch: `work/witness-operation-ledger-2026-12-12`  
Reviewed source: `node/validator-signer-journal.js`, `node/signer-cli.js`, `node/signer-witness-service.js`, `node/signer-witness-https.js`, `node/signer-anti-rollback-witness.js`.

## Decision

**Anti-rollback Witness is not yet enforced on each signing operation. Production validator signing remains blocked.**

The current implementation contains useful local journal protections and a separate Witness transport/service, but the critical components are not connected into one per-signature commit protocol. This review is a source audit, not evidence that a production backend exists.

## Confirmed source facts

1. `ValidatorSignerJournal.signOne()` validates the envelope, checks local height/round high-water marks and anti-equivocation records, then persists a local `intent` before calling `signMessage()`. After signature verification it persists the `signed` record and returns the signature.
2. The journal constructor accepts a local `signMessage` callback or local private-key DER. It has no Witness client/guard argument, no operation ID, and no authoritative operation-status resolution.
3. A pre-existing local `intent` is not a signed record. The current path proceeds to `signMessage()` again after restart; this is unsafe for the required distributed operation protocol unless the remote Witness proves the exact operation state and fencing conditions first.
4. The remote Witness client exposes only `read()`, `enroll()`, and `advance()`. It does not expose `reserveOperation()`, `resolveOperation()`, or an authenticated per-operation status lookup.
5. The HTTPS Witness server exposes only `/v1/witness/read`, `/v1/witness/enroll`, and `/v1/witness/advance`. It has no operation-status route and no per-operation request ledger.
6. The Witness service stores a validator-scoped state and its latest receipt. Its current advance retry logic can recognize only the most recent exact transition, not an arbitrary durable operation ID with a terminal tombstone.
7. The signer CLI loads a Witness trust anchor and invokes startup reconciliation, but the normal journal signing path is not wired to a remote operation-level Witness guard. Startup reconciliation is not a substitute for authorizing every signature.
8. `package.json` declares Node `>=20` and has no PostgreSQL or SQLite client dependency. No production database adapter or deployment configuration is present in the reviewed package manifest. The test service uses an in-memory backend; that is test scaffolding, not durable storage.

## Required end-to-end protocol

The implementation must make the following steps inseparable from the signer's public API:

1. Derive a stable caller-generated operation ID and canonical request digest for the exact validator, chain, signing domain, and consensus tuple/message.
2. Atomically reserve the operation in a durable, linearizable Witness ledger. An existing ID with a different digest must be rejected permanently.
3. Commit the intent at the Witness before the private key is invoked. If this cannot be authoritatively confirmed, do not call the private key.
4. Invoke the private-key provider only after the intent is confirmed committed.
5. Commit the exact signature/result (or a terminal rejection) to the same operation record before returning it to the caller.
6. On timeout, crash, restart, failover, or lost response, query the exact operation ID. Never create a new ID to work around an unknown result.
7. If status is PENDING, unknown, unavailable, or not provably terminal, keep the signer faulted and refuse all signing until safe operator recovery.
8. Retain terminal operation records/tombstones for the entire anti-rollback lifetime; status reads must be authoritative and fenced against delayed commits.

## Backend and deployment gate

A production backend must demonstrate:
- durable commit acknowledgement and crash recovery;
- serializable/linearizable per-validator operations across multiple service instances;
- unique operation-ID constraints and immutable terminal records;
- fencing/lease semantics that prevent a delayed old worker from committing after recovery;
- authenticated, no-cache operation-status reads;
- backup/restore behavior that cannot roll back the operation ledger independently of signer state;
- fault-injection tests covering crash-before-commit, commit-before-response, response loss, concurrent retries, failover, stale replica reads, and delayed requests.

Do not select an embedded or in-memory store merely because it is easy to deploy. The production storage engine and its operational ownership, backups, replication, and consistency guarantees must be explicit. Phones may run signer clients, but the independent Witness authority must remain outside the phone's local backup/rollback domain and must not be controlled by the same signer process.

## Required implementation order

1. Select and provision the independently operated durable backend and document its consistency/fencing guarantees.
2. Implement the per-operation ledger transaction API and database-level uniqueness/immutability constraints.
3. Add HTTPS operation reserve/resolve routes and strict request/response schemas.
4. Extend the remote client with stable operation IDs, canonical digests, exact retry, and status resolution.
5. Integrate a mandatory Witness guard into `ValidatorSignerJournal.signOne()`; remove every unguarded signing path when production mode is enabled.
6. Wire CLI configuration, trust anchors, lifecycle, and fail-closed startup/recovery behavior.
7. Add crash/failover/fencing tests and an independent review before enabling any production key.

## Release gates

- Keep Issue #206 open until all implementation and recovery tests pass.
- Keep the Witness implementation PR in draft until source code, backend integration, and tests exist.
- Do not merge this documentation-only workstream into `main` as if it completed anti-rollback.
- Do not enable production signing, real validator keys, Genesis changes, or Mainnet operations based on these documents or passing unrelated CI checks.


## 2026-12-12 follow-up: additional source-level blocker

A follow-up inspection of the current remote client and service confirms an additional blocker for the proposed independent quorum:

9. The current Witness receipt is **not a digital signature**. The service computes `receiptId` as an unkeyed SHA-256 digest of receipt fields. The client recomputes that digest and checks field equality, but it does not verify a signature under a pinned Witness authority public key. TLS/mTLS authenticates the transport peer; it does not make a compromised Witness application truthful. A compromised service can fabricate a self-consistent hash receipt.
10. Consequently, the proposed 3-of-4 profile cannot be implemented by simply sending the current receipt to four endpoints. Each authority needs a distinct signing key held outside its database and general-purpose application host, a versioned pinned authority set at the signer, and a signed receipt format with domain separation and canonical encoding.
11. The current signer journal persists a local intent before calling its key provider, which is a useful local safeguard, but the call path has no required remote operation reservation/commit. It can therefore sign while the remote Witness is unavailable or compromised because it is not consulted by `signOne()`.
12. The current Witness client has no caller-supplied operation ID, no per-operation status query, and no signed terminal operation receipt. The existing state receipt is only the latest generation transition and cannot resolve arbitrary accepted requests after crashes or delayed responses.

### Required implementation order (updated)

1. Specify a canonical, domain-separated, authority-signed receipt format and pinned authority-set lifecycle (activation, rotation, revocation, rollback prevention).
2. Implement independent authority key custody and signer-side signature verification. Never keep authority signing keys in the PostgreSQL database or the same general-purpose process whose compromise the quorum is intended to contain.
3. Implement per-operation IDs, canonical request digests, PENDING/COMMITTED/REJECTED terminal outcomes, authoritative status resolution, and immutable tombstones in the PostgreSQL transaction layer.
4. Implement the HTTPS API and client for reserve, resolve, and commit operations; authenticate status queries and disable caching.
5. Integrate the guard into every signer entry point so that no private-key provider is called before a matching 3-of-4 committed intent is verified, and no signature is returned before the matching result reaches the required quorum.
6. Add crash, partition, split-brain, key-rotation, restore, compromised-authority, and quorum-intersection tests; independently review the protocol and implementation.

### Explicit release gate

Do not claim that a single Witness compromise is contained until signed receipts, independent authority key custody, and signer-side 3-of-4 verification are implemented and tested. The current receipt hash is an integrity checksum, not an authenticity proof. Keep the signer faulted on any missing, stale, conflicting, or unverifiable authority response.

## 2026-12-12 follow-up: operation identifier entropy and scope

The initial PostgreSQL DDL used PostgreSQL `uuid` identifiers. A UUIDv4 carries 122 random bits, which does not satisfy the operation-ledger contract's minimum 128-bit caller-generated randomness. The DDL now uses 64 lowercase hexadecimal characters (32 random bytes / 256 bits) and adds a unique index on `(chain_id, validator_public_key, operation_id)`, so an ID cannot be reused under another operation type. The audit row uses the same representation.

This is a pre-deployment schema correction; do not apply the earlier draft migration to a live database. The client API still does not generate, persist, or submit these IDs, and no PostgreSQL adapter currently enforces the uniqueness or transaction semantics.

Important scope distinction: migration 001 currently models Witness enrollment and validator-generation advances. It is **not yet** the per-consensus-signature intent/result ledger required to reserve a signing operation before invoking a private-key provider and commit its signature result before returning it. That requires a separate signing-operation schema and mandatory signer integration. Do not describe migration 001 alone as completing anti-equivocation signing protection.


## 2026-12-12 follow-up: per-consensus-signature schema foundation

Added `migrations/postgresql/002_witness_signing_operation_ledger.sql` and `tests/witness-signing-operation-schema.test.js`, with a separate contract in `witness-per-signature-ledger-contract.md`.

The proposed schema binds one caller-generated 256-bit operation ID to one validator and one exact consensus tuple (chain, validator, height, round, operation). It models `INTENT_PENDING -> INTENT_COMMITTED -> COMMITTED`, with `REJECTED` allowed only before intent commit. A committed result requires the exact Ed25519 signature bytes and a result receipt. A committed intent with an unknown key-provider outcome remains unresolved and must halt signing.

Additional database guards check enrolled validator identity and current fencing epoch, immutable operation fields, legal phase transitions, matching append-only audit events, deferred audit completeness, and non-deletable tombstones.

This remains **schema-only**. The PostgreSQL transaction adapter, signed-receipt verifier, HTTP operation routes, remote client methods, operation-ID persistence, and mandatory `ValidatorSignerJournal.signOne()` guard are not implemented. Static source assertions are not PostgreSQL execution evidence. Do not deploy Migration 002 or enable production signing until the full end-to-end path and fault-injection gates pass.

## New partial implementation: authority receipt verifier

The security branch now includes `node/witness-authority-receipts.js` with a
seven-plus-case cryptographic test suite in
`tests/witness-authority-receipts.test.js`. It verifies Ed25519 envelopes,
requires three distinct members of a four-entry pinned authority set, binds
operation-critical fields to caller expectations, and rejects duplicate,
unknown, revoked, malformed, or conflicting authority evidence.

This closes only the isolated signature-verification primitive gap. It does
**not** close the end-to-end gap:

- the current remote client still uses the legacy unkeyed receipt format;
- the HTTPS Witness service does not issue authority-signed envelopes;
- no signer CLI authority-set loading/pinning is connected to this verifier;
- `ValidatorSignerJournal.signOne()` does not require a verified intent quorum
  before invoking the private-key provider or a result quorum before returning;
- no durable PostgreSQL adapter, operation-status route, or multi-authority
  transaction/recovery implementation exists.

The serializer is constrained to the receipt schema's safe JSON subset and
rejects unsafe integers and invalid Unicode scalar strings. It still requires
cross-implementation RFC 8785/JCS vectors and independent cryptographic review.
No production signing is authorized by this partial module.



## New partial implementation: PostgreSQL signing-ledger adapter

The branch now includes `node/witness-postgres-signing-ledger.js` and
`tests/witness-postgres-signing-ledger.test.js`. The adapter is intentionally
injected with a pg-compatible Pool and mandatory receipt-quorum and validator
signature verification callbacks; no PostgreSQL driver dependency or database
credentials are embedded in the repository.

Implemented at source level:
- SERIALIZABLE transactions with the documented validator-state -> operation-row
  lock order;
- caller-supplied 256-bit operation IDs and exact identity/digest checks on retry;
- atomic reservation plus RESERVED audit event;
- quorum-verified INTENT_COMMITTED transition plus audit event;
- result signature message-digest binding and mandatory independent signature
  verification before COMMITTED transition;
- exact terminal retry comparison and explicit unknown-commit outcome;
- status lookup disabled unless the caller explicitly asserts a writable,
  authoritative primary pool.

This is not production persistence proof. The tests use a fake pg-compatible
pool to exercise query ordering and state orchestration; they do not execute
PostgreSQL triggers, constraints, isolation, durability, or failover. The
adapter is not wired into the HTTPS service, CLI, or signer journal. It does
not yet establish that the configured pool really targets the primary, that
commits are synchronously durable across the selected RDS topology, or that
authority receipt issuance and key custody are independent.


## 2026-12-12 follow-up: PostgreSQL adapter boundary

A first transaction-adapter implementation now exists in `node/witness-postgres-signing-ledger.js`, with unit tests in `tests/witness-postgres-signing-ledger.test.js`. It requires injected signed-receipt quorum and validator-signature verifiers, uses SERIALIZABLE transactions for mutations, locks validator state before operation rows, and reports a lost COMMIT acknowledgement as an unknown outcome. Its status path uses an authoritative-primary configuration flag and a validator-row lock barrier before returning NOT_FOUND.

This is a meaningful source-code foundation, but it does **not** close the production backend gate:

- The current tests use a FakePool. They do not execute migrations or SQL against PostgreSQL and do not reproduce PostgreSQL MVCC, unique-index races, serialization failures, deadlocks, trigger behavior, WAL durability, or failover.
- The repository package manifest still has no `pg` driver dependency, database migration runner, connection/TLS configuration, or provisioned PostgreSQL endpoint.
- The adapter's injected verifier functions are trust boundaries. The production composition root must supply the real Ed25519 quorum verifier and correct validator-signature verifier; a permissive test double must never be reachable from production configuration.
- `authoritativePrimary: true` is only a caller assertion. Production deployment must enforce primary-only routing and prove that status reads cannot hit a lagging replica.
- The adapter is not called by `ValidatorSignerJournal.signOne()`, the remote Witness HTTP service, or the CLI. It therefore does not yet prevent an unguarded private-key invocation.
- A database transaction can ensure atomic state/audit updates, but it cannot itself establish independent authority truth or make an unkeyed receipt authentic.

### Next required gate

Add a dedicated PostgreSQL integration CI job using a pinned PostgreSQL service image, apply migrations 001 and 002 from an empty database, and run adapter tests against the real server. Include two-connection races for duplicate operation IDs and consensus tuples, concurrent fencing changes, trigger rejection, rollback on audit failure, serialization retry with the same ID, and primary-loss/unknown-COMMIT recovery. Keep production signing disabled until this job and the signer integration tests pass.


## 2026-12-12 follow-up: first live PostgreSQL integration gate

Added `tests/witness-postgres-integration.test.js` and
`.github/workflows/witness-postgresql.yml`. The dedicated GitHub Actions job
starts a disposable PostgreSQL 16.6 service, applies migrations 001 and 002
against a fresh database, and exercises the pg-backed adapter against the real
server. The test uses ephemeral Ed25519 keys and the actual
`verifyWitnessReceiptQuorum()` implementation; no production keys or external
database credentials are used.

Verified on commit
`4b634d84291ed4d84c26d8c4376ebfa6227f7649` by workflow run
`49030554003` (job `postgres-integration`): **success**.

The integration test exercised:
- both migrations execute successfully on PostgreSQL 16.6;
- reservation, exact retry, intent commit, and signature-result commit;
- real Ed25519 verification for three distinct Witness authority receipts;
- real validator-signature verification and authoritative status lookup;
- same consensus tuple with a different operation ID is rejected;
- two concurrent independent connections racing on the same consensus tuple
  produce exactly one durable reservation;
- a deferred audit-completeness failure rolls back the inserted operation;
- append-only audit and non-deletable operation tombstone triggers reject
  deletion;
- a stale fencing epoch is rejected after the validator fence advances.

This closes the first live-database migration and adapter-integration gate. It
does **not** prove RDS Multi-AZ failover durability, crash recovery after an
ambiguous COMMIT, stale-replica exclusion, backup/restore safety, production
database-role isolation, or performance under sustained load. The test uses a
single ephemeral PostgreSQL instance and a test-only in-process authority
quorum key set.

The production integration blockers remain unchanged:
- no deployed PostgreSQL endpoint, TLS configuration, dedicated runtime role,
  migration runner, or managed database;
- the current Witness HTTPS service still exposes only read/enroll/advance;
- no operation reserve/intent/result/status HTTP routes or corresponding
  remote-client API are wired;
- `ValidatorSignerJournal.signOne()` still invokes its configured key provider
  after only its local intent and has no mandatory Witness operation guard;
- no end-to-end test proves that missing quorum, stale authority set, unknown
  status, network partition, or commit ambiguity prevents private-key use;
- independent authority key custody, rotation/revocation, and quorum operation
  remain deployment and protocol gates.

Keep PR #218 in Draft. Do not deploy the migrations to a live database, merge
as production-ready, or enable production validator signing based solely on
this integration job.


## 2026-12-12 follow-up: reject negative authority receipts at commit boundary

The first negative-receipt integration regression test exposed a real adapter
authorization gap: `validateExpectedReceipt()` accepted an otherwise valid,
authority-signed `terminalStatus: REJECTED` receipt as input to the
`INTENT_COMMITTED` transition. A signature proves who issued a receipt; it
does not turn a rejection into authorization.

Fixed in `node/witness-postgres-signing-ledger.js` by requiring
`expected.terminalStatus === "COMMITTED"` before any receipt bundle can
authorize a commit transition. The same shared validation path is used for
both intent and signature-result commits. The regression test signs a real
3-of-4-format receipt set with ephemeral Ed25519 authority keys and proves a
validly signed negative receipt leaves the operation in `INTENT_PENDING`.

Verification:
- The regression test failed before the fix with `Missing expected rejection`,
  confirming the test exercised the actual gap.
- PostgreSQL integration workflow run `49030798842` on commit
  `0481169f005aa2569d79671c07a45b5b2de78c5a`: **success** after the fix.
- This is an adapter-level authorization correction, not evidence that the
  HTTPS API, remote client, or signer call path is integrated.

## 2026-12-12 follow-up: local signer recovery hardening and signature-result receipt binding

The current branch has since added two source-level improvements that supersede the earlier statements above about local operation identity and blind retry:

- ValidatorSignerJournal now persists a random 256-bit operationId in each durable intent and migrates legacy records once. The ID is stable across subsequent restarts and is not regenerated for an unresolved operation.
- The call that creates and durably persists a new intent is the only call allowed to invoke the external key provider. A later same-process retry or restart that finds an unresolved intent fails with SIGNER_KEY_INVOCATION_OUTCOME_UNKNOWN. A successfully persisted signed record is replayed exactly without another provider invocation.
- Regression coverage now exercises provider response loss, persistence failure after a valid provider signature, unresolved restart, and exact replay of a durably stored signature.

A further receipt-binding issue was identified and corrected:

- Earlier SIGNATURE_RESULT receipts bound the operation/request but did not bind the exact validator signature bytes. A receipt could therefore attest to a generic committed result without cryptographically identifying which signature was committed.
- Receipt payloads now require resultDigest: null for ENROLL and INTENT; for SIGNATURE_RESULT, SHA-256 of the exact 64-byte Ed25519 signature.
- resultDigest is part of the quorum-critical projection. The PostgreSQL adapter derives it from the signature bytes rather than trusting a caller-supplied digest.
- Tests cover valid signature-result receipt binding and reject a validly signed authority receipt set whose result digest differs from the signature being committed.

These changes strengthen local crash safety and the isolated adapter/verifier boundary. They do NOT establish distributed signer authorization. In particular:

1. ValidatorSignerJournal.signOne() still has no mandatory independent 3-of-4 Witness guard.
2. The operation ID is currently local journal state; it is not yet sent to four independent authority-local ledgers.
3. The PostgreSQL adapter still models one database ledger and does not implement four independently operated authorities or their local receipt issuers.
4. The HTTPS service, remote client, and CLI still lack the complete reserve/intent/result/status quorum workflow.
5. No production authority keys, governance ceremony, RDS instance, credentials, or endpoint are provisioned.
6. A local signed record is not equivalent to a verified 3-of-4 result quorum. Until the end-to-end protocol is integrated, callers must not interpret local replay as Witness finality.

The exact-head CI for the latest commits must be green before treating these changes as verified. Keep PR #218 Draft and keep production signing disabled.
