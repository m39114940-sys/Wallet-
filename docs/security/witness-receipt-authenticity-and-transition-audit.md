# Witness receipt authenticity and transition-model audit

Status: release-blocking security finding (2026-12-12)

## Scope inspected

Source reviewed on the PR head:
- `node/signer-witness-service.js`
- `node/signer-anti-rollback-witness.js`
- `node/validator-signer-journal.js`
- `node/signer-cli.js`
- `docs/security/signer-witness-http-api.md`

## Finding 1 — receiptId is not a cryptographic signature

The Witness service computes `receiptId` as SHA-256 over the receipt fields. The client recomputes the same hash and checks the fields. This detects accidental inconsistency, but it does not authenticate who issued the receipt: anyone able to construct the same fields can calculate the hash.

The current HTTPS/mTLS channel authenticates a live connection according to its TLS trust configuration. It does not turn the hash into a portable signed statement, nor does the receipt itself prove independent quorum authorization to an offline verifier.

Required remedy:
- define a versioned canonical receipt encoding and domain separator;
- sign the receipt with a dedicated Witness signing key or threshold/quorum key whose public trust root is pinned independently from the response;
- verify signature, signer-set epoch, chain ID, validator identity, signer instance/fencing epoch, old/new generation, old/new journal digest, operation ID, and audit sequence at the consumer;
- specify key rotation/revocation and replay/freshness rules;
- add tamper, wrong-key, stale-epoch, replay, and quorum-threshold tests.

Do not describe the current SHA-256 receipt ID as a signature or cryptographic proof.

## Finding 2 — current advance API is a single CAS, not a recoverable prepare/commit protocol

The current `advance` request accepts expected generation/digest and next generation/digest. It performs one linearizable compare-and-set and supports an exact retry of the previous transition. The persisted record has no pending prepared operation state.

That is useful CAS behavior, but it does not by itself represent the lifecycle needed to coordinate a local journal write, a private-key operation, and external Witness durability across crashes. A separate versioned state machine is needed (for example, PREPARED, COMMITTED, ABORTED) with immutable operation IDs and exact idempotent transition receipts. Its recovery semantics must be specified before integration.

## Finding 3 — startup check is not a per-signature fencing check

The CLI runs reconciliation before opening the remote signing listener. The remote signing service then calls the local journal's `sign` method. The inspected path has no Witness transition or independently enforced fencing check on each signing operation. A startup-only check cannot revoke a stale process that remains alive after another host takes ownership.

A fencing epoch must be enforced at the component that actually holds/uses the private key (ideally an HSM or isolated signing service). A lease or local mutex alone is insufficient because a partitioned old host may still possess an exportable key.

## Required release gates

1. Signed/threshold-authenticated Witness receipts with independent trust roots.
2. Versioned crash-recoverable prepare/commit/recovery state machine.
3. Per-operation fencing enforced by the key-holding boundary.
4. A production backend demonstrating durable linearizable transactions, authenticated fresh reads, failover/restore safety, and multi-host contention.
5. Fault-injection tests for every crash boundary and ambiguous network outcome.
6. Integration tests proving the actual signer verifies the Witness proof/receipt before it can invoke the key.

Until all gates are met, keep production signing disabled and do not merge this PR as production-ready. This audit records source facts and requirements; it does not claim these protections have been implemented or tested.
