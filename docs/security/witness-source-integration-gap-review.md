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
