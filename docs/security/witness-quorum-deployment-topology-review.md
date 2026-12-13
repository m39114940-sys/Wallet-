# Witness quorum deployment topology review

Date: 2026-12-12  
Status: **blocking architecture review; no production topology approved**  
Related: PR #218, Issue #206, `witness-independent-quorum-profile.md`, `witness-postgres-signing-ledger.js`.

## Executive finding

The current 3-of-4 authority proposal and the PostgreSQL signing-ledger adapter do not yet define a coherent independently operated deployment topology.

The quorum profile requires four authorities to have separate durable ledgers, signing keys, operators, cloud/root accounts, and deployment control planes. The adapter, however, accepts a bundle of at least three authority-signed receipts and verifies that quorum inside one PostgreSQL-backed transaction before it commits an intent or signature result.

Those are not automatically compatible designs. Deploying four copies of the current adapter does not resolve the issue: each copy would need to know which authority is the local authority, what that authority may sign, how its own state transition is made durable before it issues a receipt, and how the signer aggregates the resulting independent receipts. Conversely, putting four service instances over one database or one shared application-controlled ledger weakens the independence assumption the quorum is intended to provide.

This is a release blocker, not a minor implementation detail.

## What the current code actually establishes

### Implemented

- A PostgreSQL adapter with SERIALIZABLE mutation transactions, validator-first row locking, operation identity/digest checks, audit writes, and status barriers.
- An injected receipt-quorum verifier; the adapter rejects commit transitions unless the verifier reports at least three matching authorities.
- An Ed25519 receipt verification primitive that can validate three distinct authorities against a pinned authority set.
- A real PostgreSQL CI integration test for migrations and a single adapter/database instance.

### Not established

- Four separately deployed authority services, each with its own independently administered database and signing key.
- A local-authority identity and authorization boundary in the PostgreSQL adapter.
- A safe protocol for an authority to durably reserve and commit its own state before signing a receipt.
- A signer-side coordinator that contacts all four authorities, validates their individual signed responses, and obtains a matching 3-of-4 quorum.
- A recovery protocol for partial progress where some authorities committed and signed while others timed out or remained pending.
- An end-to-end test proving that one compromised authority, one compromised database, or one cloud account cannot fabricate a quorum or cause conflicting signer authorization.

## Why the current transaction boundary is ambiguous

The adapter methods `commitIntent()` and `commitResult()` receive a `receiptBundle`, verify the 3-of-4 quorum, then write the phase transition and audit event into the adapter's PostgreSQL database.

That creates two materially different possible topologies:

1. **One shared PostgreSQL ledger behind multiple Witness HTTP instances.**  
   This can provide a shared transactional state machine, but the instances and database are not four independent authorities. A compromise of the shared database or its privileged administration can affect the common ledger. Four HTTP endpoints backed by one database do not constitute four independent durable witnesses.

2. **One PostgreSQL ledger per authority.**  
   This better matches operational independence, but the current adapter does not define a local authority signing lifecycle. If each authority waits for a 3-of-4 bundle before committing its own state, the protocol risks a circular dependency: authorities need signed receipts from other authorities to commit the state from which those receipts are produced. If each authority commits and signs first, the protocol must define exactly what that first signed receipt means, how it is made irrevocable, and how a signer safely handles a partial quorum.

Neither topology may be silently assumed to be secure.

## Required protocol separation

The design must separate three roles that are currently conflated:

### A. Individual authority state machine

Each authority must independently:

- authenticate the signer and enforce its own validator/signer enrollment and fencing state;
- reserve the exact operation ID and request digest in its own durable ledger;
- reject operation-ID reuse with a different digest and conflicting consensus tuples;
- make each accepted transition monotonic and terminal outcomes immutable;
- issue a signed receipt only for a state transition that its own authority has durably committed;
- retain enough tombstone and audit data to resolve exact retries after restart or failover.

An authority must never sign a claim about another authority's database or state.

### B. Signer-side quorum coordinator

The signer, not a shared Witness database, must:

- persist one stable 256-bit operation ID and canonical request digest locally before network calls;
- submit the exact same operation to all four authority endpoints;
- verify each response against the locally pinned authority set and exact outstanding operation;
- count at most one valid receipt per authority ID;
- accept only three matching, committed receipts for the required phase;
- halt on conflicts, stale authority sets, invalid signatures, unknown status, or fewer than three valid responses;
- resolve retries and partial progress using the same operation ID only.

The coordinator must not infer that a timeout means an authority did not commit.

### C. Private-key invocation gate

The signer journal must make the following ordering unavoidable:

1. Persist the local operation ID, request digest, and pending state.
2. Obtain and verify a matching 3-of-4 committed INTENT quorum.
3. Only then invoke the validator private-key provider exactly once for that operation.
4. Verify the produced signature against the validator public key and exact message.
5. Submit the signature result to the authorities using the same operation ID.
6. Return the signature only after a matching 3-of-4 committed SIGNATURE_RESULT quorum is verified.
7. If any step has an unknown outcome, keep the operation unresolved and fail closed. Never create a replacement operation ID to escape ambiguity.

The private-key provider must not be reachable through an alternate, unguarded path in production mode.

## Recommended protocol direction for review

Treat each Witness authority as an independent state machine and signer-facing HTTPS endpoint. Each endpoint should accept one exact operation request and return only its own authority-signed response after its own durable transition. The signer coordinator should aggregate and verify responses.

Do not require one authority's database transaction to verify a quorum of receipts from the other authorities before that authority can durably record its own operation. Instead, define the authority-local transition protocol and the signer-visible quorum semantics separately.

This recommendation is a direction for protocol review, not an approved or implemented protocol. In particular, the team must still specify:

- whether an authority's first durable receipt is a reservation, a committed intent, or another explicitly named phase;
- how a quorum is formed without making authority state depend on a circular receipt exchange;
- what happens when only one or two authorities commit before a partition;
- how an authority can safely recover a pending operation without changing its signed history;
- how the signer distinguishes authoritative NOT_FOUND from a stale or lagging read;
- how result receipts bind the exact signature bytes or their digest;
- how the system prevents an authority from signing two conflicting terminal outcomes;
- how authority-set rotation and revocation interact with operations already pending.

## Required test matrix before integration

Tests must use four separately instantiated authority ledgers and four distinct ephemeral authority keys. A single in-process shared database with four keypairs is useful for protocol unit tests, but it is not evidence of administrative or infrastructure independence.

At minimum, exercise:

1. All four authorities commit the same intent and result.
2. Exactly three authorities commit; the fourth is unavailable.
3. Two authorities unavailable: signing is refused.
4. One authority returns a valid but conflicting receipt.
5. One authority returns a duplicate identity under a second endpoint or certificate.
6. One authority is malicious and signs a conflicting transition.
7. A partition occurs after one or two authorities commit.
8. The signer crashes after receiving one, two, or three receipts and restarts with the same operation ID.
9. A delayed old request arrives after a newer fence is established.
10. A database failover occurs after durable commit but before HTTP response.
11. A status read is routed to a stale replica and must not authorize retry or signing.
12. A committed intent exists but the signer crashes before invoking the key provider.
13. The key provider returns a signature but the result quorum is not reached.
14. A valid result receipt is replayed for a different operation ID, message digest, validator, chain, or signer instance.
15. An authority key is revoked while an operation is pending.
16. Authority-set rollback or same-version equivocation is presented.
17. An authority database is restored from a backup older than its last signed checkpoint.
18. The same consensus tuple is submitted with a different operation ID to each authority.

Every negative case must assert the validator private-key provider call count and signature-return count. Missing or ambiguous quorum must produce zero new private-key invocations and zero returned signatures.

## Decision and release gates

- Do not deploy four copies of the current adapter and call them independent authorities.
- Do not place four authority endpoints over one shared database and count them as four independent durable votes.
- Do not enable production signing or wire this adapter into `ValidatorSignerJournal.signOne()` until the authority-local protocol and signer-side coordinator are specified, implemented, and independently reviewed.
- Keep PR #218 Draft and unmerged.
- Keep Issue #206 open.
- The current PostgreSQL integration CI remains valid evidence for one adapter against one disposable PostgreSQL instance only; it is not evidence of the proposed 3-of-4 deployment topology.

## Next implementation gate

Before adding HTTP operation routes, revise the protocol and adapter boundary so that:
1. an authority-local ledger can durably reserve and commit its own operation without depending on receipts from a quorum that includes itself;
2. each authority can issue only its own signed receipt after its own durable transition;
3. a signer-side coordinator can gather, validate, and persist a 3-of-4 quorum;
4. the local signer journal can make the quorum gate mandatory before key use and before signature return.

Only after those interfaces are stable should the HTTPS routes, remote client, CLI wiring, and multi-authority fault-injection suite be implemented.
