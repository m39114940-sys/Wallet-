# Witness authority-local migration 004 — security review

Date: 2026-12-13  
Scope: source-level review of `migrations/postgresql/004_witness_authority_local_signing_journal.sql` and `tests/witness-authority-local-schema.test.js` on `main`.  
Status: review findings only; no database migration was executed as part of this review.

## What migration 004 already establishes

- A singleton authority identity row is structurally intended for one authority per database.
- Local journal head, operation, and audit tables bind validator, operation ID, consensus tuple, request/message digests, and fence epoch.
- A uniqueness constraint prevents two operation IDs from claiming the same validator/height/round/type tuple.
- Operation phase checks distinguish RESERVED, INTENT_COMMITTED, RESULT_COMMITTED, and REJECTED.
- Trigger functions attempt to enforce immutable operation identity, monotonic head generation/audit sequence, and append-only audit rows.
- Receipt payloads are stored separately for intent, result, and rejection.
- Delete/truncate guards are present for the principal journal tables.

These are useful database-level guardrails, but do not by themselves prove that the migration executes correctly or that a deployed authority is independently administered.

## Blocking findings before production authority use

### L1 — Authority identity is not yet bound end-to-end to the local database and signing key

The migration creates `witness_local_authority_identity`, but the reviewed issuer constructor accepts `authorityId`, `keyId`, `authoritySetVersion`, and `privateKey` as runtime configuration. The issuer delegates state reading/sequence allocation to a callback; the reviewed code does not itself prove that the callback reads the singleton identity row and checks that the configured authority ID/key ID/public key match it.

Required:
- Read the singleton identity from the same authoritative database transaction used for the state snapshot/sequence allocation.
- Bind the receipt signing public key fingerprint to the configured key ID and pinned authority registry.
- Fail closed if the DB identity, runtime identity, key ID, authority-set version, or signing key do not match.
- Prevent the runtime database role from changing the identity row; identity changes require a separate audited offline ceremony and authority-set rotation.

### L2 — Least-privilege role provisioning is not specified by migration 004

The migration revokes privileges from PUBLIC, but it does not create or grant an explicit least-privilege runtime role. It also cannot prevent a database owner/superuser from disabling triggers, changing data, or rewriting local state.

Required:
- A separate deployment/role-provisioning migration or operator procedure.
- Separate migration-owner, authority-runtime, read-only-monitor, and backup roles.
- Runtime role limited to the exact required SELECT/INSERT/UPDATE operations; no DDL, ownership, trigger management, table ownership, DELETE, TRUNCATE, or identity-row mutation.
- Explicitly document that a database superuser compromise is a compromise of that authority's local trust domain; quorum must tolerate one authority being malicious, not claim the local database is tamper-proof against its owner.
- Verify grants with real PostgreSQL role tests, including negative privilege tests.

### L3 — Existing schema tests are source-text assertions, not PostgreSQL execution tests

`tests/witness-authority-local-schema.test.js` reads the SQL file and matches expected strings/regexes. The package manifest reviewed here does not show a PostgreSQL client dependency or a migration integration command. These tests cannot prove that PostgreSQL accepts the DDL, that deferred constraint triggers fire as intended, or that lock ordering and isolation behavior hold under concurrency.

Required:
- Execute migration 004 against the minimum supported PostgreSQL version in CI.
- Test clean install and upgrade/backfill paths against migrations 001–003.
- Test deferred constraint triggers on COMMIT, constraint failures, concurrent transactions, deadlocks/timeouts, and rollback.
- Test real role privileges and attempted trigger/table mutation as the runtime role.
- Use at least four separately provisioned PostgreSQL instances for the independent-authority acceptance suite.

### L4 — Audit rows are append-only at the SQL trigger layer, but no independently verifiable audit-chain proof is established here

The audit table has sequence and event uniqueness constraints, and mutation guards. The reviewed schema does not by itself provide a cryptographic hash chain over the complete audit event history or an externally anchored checkpoint. Trigger protections are not a defense against a privileged database owner.

Required:
- Define canonical audit-event encoding and a domain-separated hash chain/checkpoint.
- Periodically anchor signed checkpoints outside the authority database, with monotonic sequence and authority identity.
- Provide an independent verifier that detects gaps, reordering, truncation, and conflicting restored backups.
- Preserve the distinction between local audit-chain checkpoints and signer operation/journal digests.

### L5 — Recovery and restore semantics need explicit acceptance proof

The schema stores receipt payloads for deterministic post-commit re-signing, but schema text alone does not prove that the service can distinguish an unknown commit acknowledgement from a non-committed operation after restart, or that restored backups cannot roll the authority head backwards.

Required:
- Same operation ID and exact canonical request bytes for every retry.
- Authoritative primary status barrier after connection loss; no replica fallback for a definitive absence result.
- Backup restore procedure that checks external monotonic checkpoints before serving requests.
- Quarantine the authority on a stale/conflicting restore; never silently reset its head or re-enroll it.
- Fault-injection tests for process crash before/after COMMIT acknowledgement, storage restart, stale restore, and replica lag.

## Implementation boundary

Do not make the signer use this schema until a dedicated authority-local adapter exists and passes real PostgreSQL integration tests. Do not merge this review into a claim of implementation completion. The signer-side quorum coordinator remains a separate layer: each authority commits its own local transition and receipt first; the signer later verifies three distinct authority receipts.

## Release decision

**Production Witness signing remains blocked.** No Genesis, consensus, Testnet/Mainnet activation, token economics, or real-funds change is authorized by this review.
