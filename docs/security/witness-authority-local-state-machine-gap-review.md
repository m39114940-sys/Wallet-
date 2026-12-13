# Witness authority-local state machine: implementation gap review

Date: 2026-12-12
Reviewed head: 83e2095d5505c9a0b99627e29d97577e2274cd69
Status: **blocking design review; no production activation**

## Executive finding

The branch has useful building blocks for a 3-of-4 Witness protocol, but it does not yet contain a complete authority-local signing state machine. In particular, the current PostgreSQL signing ledger (migration 002 and `node/witness-postgres-signing-ledger.js`) is a quorum-aware signer-side ledger: its `commitIntent` and `commitResult` paths expect a quorum receipt bundle. It is therefore not the correct implementation to run independently inside each authority as the primitive that creates that authority's own receipt. Reusing it unchanged would create a circular dependency: an authority would need a quorum of receipts before it could commit the local state from which its own receipt must be issued.

## Verified schema and code observations

1. Migration 001 stores validator enrollment/advance state in `witness_validator_state`, with `generation`, `journal_digest`, `fence_epoch`, and `last_committed_sequence`.
2. Migration 002 stores each consensus signing operation in `witness_signing_operations` and its append-only events in `witness_signing_audit`. It enforces a unique consensus tuple and the phases `INTENT_PENDING`, `INTENT_COMMITTED`, `COMMITTED`, and `REJECTED`.
3. Migration 002's transition trigger validates operation identity, fence/enrollment, and legal phase changes. It does not advance `witness_validator_state.generation` or `journal_digest` when a signing intent/result is committed.
4. The existing PostgreSQL signing-ledger adapter requires `verifyReceiptQuorum` and a caller assertion `authoritativePrimary === true`. It commits supplied receipt bundles; it is not an authority-local receipt issuer.
5. The authority state issuer signs a statement only after its injected `readAndAllocateStatementSequence` callback returns. The PostgreSQL composition allocates a monotonic statement sequence in the same transaction as the injected state read, but the current integration test supplies a fixture reader that returns static state rather than reading and locking the actual validator/operation/audit rows.
6. Consequently, the present code cannot yet prove that the signed state statement's generation and journal digest represent the exact durable per-signature operation state. A concrete reader alone would not repair this: migration 002 currently does not maintain a signing-journal generation/digest.

## Required architecture correction

Keep two distinct layers:

- **Authority-local transaction layer (one deployment per independent authority):** accepts an exact operation ID and request digest; enforces validator identity/fence and consensus-tuple uniqueness; commits its own reservation/intent/result state and append-only audit evidence atomically. It must not wait for receipts from other authorities.
- **Signer-side quorum layer:** contacts four separately operated authority endpoints, verifies their signed receipts against the pinned authority set, requires 3 matching authorities, and only then permits the next signer action.

A local authority may issue its signed receipt only after its own database transaction has durably committed. The authority must not need a 3-of-4 receipt bundle to commit that local state.

## Migration 004 design requirements (do not retrofit migrations 001-003)

A new reviewed migration should establish an authority-local signing journal, not simply add another global quorum table:

1. One authority identity per database deployment, bound to a deployment configuration value that cannot be selected per request.
2. A per-validator authority-local journal head containing generation, 32-byte journal digest, fence epoch, signer identity/status, and a monotonic local audit/checkpoint reference.
3. Per-operation rows keyed by chain, validator, and 256-bit operation ID, plus a unique constraint on (chain, validator, height, round, operation_type) to prevent fresh-ID equivocation.
4. Exact request/message digests and immutable operation identity.
5. Local phases with explicit transitions: `RESERVED -> INTENT_COMMITTED -> RESULT_COMMITTED`, and `RESERVED -> REJECTED`. No terminal rewrites or deletes.
6. Every phase transition updates the local journal head by exactly one generation and appends its matching audit event in the same transaction. The resulting journal digest must be computed from a deterministic, versioned transition encoding; no timestamps, database sequence IDs, or authority-specific metadata may enter the cross-authority shared logical digest.
7. The local audit/checkpoint identifier remains authority-specific, is bound into that authority's receipt, and is independently checked against its local append-only history.
8. The receipt payload and signature are generated only after commit. A crash after commit but before response must permit exact same-ID recovery and deterministic re-issuance of the same logical receipt, without another state transition or sequence reuse.
9. All mutations and authoritative status reads lock the validator journal-head row first, then operation row, then append-only audit row. Status must run against the authoritative writable consistency domain; a replica must never authorize NOT_FOUND.
10. A dedicated non-owner runtime role receives only reviewed procedure execution rights. Migration owner, database administrator, cloud administrator, and receipt-key operator are separate principals. Triggers are defense in depth, not protection from superusers.
11. Keep migration history append-only. Do not edit 001-003 to retrofit these guarantees.

## Required authority-local API semantics

- `reserve(operation)`: idempotent exact retry; rejects same ID/different digest and same consensus tuple/different ID. No private-key invocation.
- `commitIntent(operation)`: local atomic transition only; no external quorum input. After commit, the authority signs and returns its own intent receipt.
- `commitResult(operation, signature)`: verifies the exact validator signature and digest, commits the result transition locally, then signs/returns its own result receipt.
- `status(operationId)`: authoritative, validator-lock-barrier read. `NOT_FOUND` only permits exact same-ID retry; it never authorizes a new ID or a key call.
- Any ambiguous commit response: destroy the connection, return an explicit unknown-outcome result, and resolve the same ID against the authoritative primary.

## Required test topology

The existing disposable PostgreSQL integration job is useful but exercises one database. It does not prove operator or database independence. Add a separate integration harness that starts four independent PostgreSQL instances (separate data directories/containers and credentials), four authority keys, and four authority services. Assert:

- each authority commits intent without waiting for any other authority;
- each receipt is issued only after its own local commit;
- 3 matching receipts permit the signer gate; 2 do not;
- a valid conflicting fourth receipt halts;
- same-ID/different-digest and same-tuple/different-ID attacks fail independently at every authority;
- commit-ack loss followed by same-ID status/retry returns the same logical result;
- restart, partition, and per-authority database rollback quarantine only the affected authority;
- one database or one authority key cannot manufacture a 3-of-4 quorum;
- no signature is returned until result quorum is verified;
- private-key invocation count remains exactly bounded across every crash/recovery path.

A single PostgreSQL instance with four authority IDs or four keys is not an acceptable substitute for independent stores.

## Decision

Do not add a concrete production state reader or wire the current adapter into the signer until migration 004 and the authority-local adapter exist. Doing so now would risk signing statements from a journal head that is not advanced by the per-signature lifecycle, and would conflate local receipt issuance with signer-side quorum verification.

Keep PR #218 Draft. No consensus, Genesis, economics, production keys, or production signing configuration is changed by this review.
