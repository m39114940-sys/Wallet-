# Independent Witness authority protocol v1 — design proposal

**Status:** PROPOSAL — requires protocol, operator, and independent security review.  
**Date:** 2026-12-13  
**Related:** Issues #206, #211, #216; PR #220; `witness-quorum-deployment-topology-review.md`.

> This document proposes a protocol boundary. It does not authorize production signing, deploy a database, approve a cloud account, or enable Mainnet.

## 1. Decision sought

Adopt four independently operated Witness authorities with a **3-of-4 signer-verified quorum**. Each authority owns its own durable state machine and database. Each authority issues only its own signed statement after its own transaction is durable. The signer aggregates and verifies the quorum; an authority must not require a quorum of other authorities' receipts before it can commit the local state that produces its own receipt.

This separates three roles:

1. **Authority-local state:** each operator independently reserves and commits an operation.
2. **Signer-side quorum:** the signer verifies three matching statements from distinct pinned authorities.
3. **Key invocation boundary:** a fenced key provider refuses stale signer epochs and makes an operation ID idempotent/recoverable.

## 2. Evidence in the current source

The following are source facts on `main` at merge commit `46c7e0e3721a475dcfb25a561a5cc420da6992d9`:

- `node/witness-postgres-signing-ledger.js` implements PostgreSQL `reserve`, `commitIntent`, `commitResult`, and `status`.
- Its `commitIntent` and `commitResult` methods receive and verify a preassembled receipt bundle before committing their database transition.
- `node/witness-independent-quorum-coordinator.js` collects four authority clients and verifies a 3-of-4 receipt quorum, but its persistence callbacks and authority clients are injected.
- `node/validator-signer-journal.js` still owns the direct local `signMessage` call. `signOne()` does not invoke the independent quorum coordinator or the remote Witness client.
- `node/signer-cli.js` performs startup reconciliation; this is not authorization for each individual signature.
- `docs/security/witness-quorum-deployment-topology-review.md` identifies the circular-dependency risk if every authority waits for a 3-of-4 bundle before committing its own state.

The merged PostgreSQL integration tests establish useful database behavior against a disposable CI database. They do not establish four independently administered authorities, independent failure domains, or production key fencing.

## 3. Quorum and threat model

- Four authority identities and public keys are pinned by the signer under a versioned authority set.
- A valid operation requires three matching, cryptographically valid receipts from three distinct, non-revoked authority IDs.
- The intended safety model tolerates at most **one Byzantine or unavailable authority** at a time.
- With two unavailable authorities, signing stops. Availability must never be recovered by lowering the threshold.
- Any two 3-of-4 quorums intersect in at least two authorities. If at most one authority is Byzantine and each honest authority durably refuses a conflicting reservation for the same consensus tuple, two conflicting operations cannot both obtain a valid quorum.
- This intersection argument fails if two authority state stores can be rolled back or administered as one trust domain. Independent administration, anti-rollback evidence, and restore testing are mandatory.

## 4. Authority-local state machine

Each authority runs its own HTTPS service and its own managed PostgreSQL database. Its database must not be shared with another authority for the purpose of counting independent votes.

### Operation states

```text
ABSENT -> RESERVED -> RESULT_COMMITTED
                   \
                    -> remains RESERVED while result is unresolved
```

- `RESERVED` is an immutable, durable reservation of one exact operation ID, request digest, message digest, signer identity, fence epoch, and consensus tuple.
- `RESULT_COMMITTED` is an immutable terminal record binding the exact signature digest and the same operation identity.
- A timeout does not change state.
- A conflicting operation ID or a different digest for an existing ID is rejected.
- An authority never deletes a reservation to make a conflicting operation possible.
- A pending reservation is not silently expired. Any future abort/release operation requires a separately reviewed protocol proving that no signature can still be produced by an old or partitioned signer.

### Reserve transaction

For `RESERVE(operation)`, each authority independently performs one serializable transaction:

1. Authenticate the signer mTLS identity and bind it to the enrolled validator and signer instance.
2. Lock the validator's local state and verify `ACTIVE`, owner epoch, fence epoch, and authority-set policy.
3. Check operation-ID idempotency and the unique consensus tuple `(chain, validator, height, round, operationType)`.
4. Insert the immutable reservation and append its local audit event in the same transaction.
5. Commit durably.
6. Only after commit, issue that authority's signed `RESERVED` receipt.

A retry with the same ID and same digest returns the same durable reservation and equivalent receipt. A retry with the same ID but different bytes is rejected. The authority does not wait for receipts from the other three authorities.

### Result transaction

For `COMMIT_RESULT(operationId, signature)`, each authority:

1. Loads the exact durable reservation from its primary database.
2. Checks the operation ID, request digest, validator, signer instance, consensus tuple, owner epoch, and fence epoch.
3. Verifies the signature against the enrolled validator public key and exact canonical message.
4. Computes the digest of the exact signature bytes.
5. Atomically changes `RESERVED -> RESULT_COMMITTED` and appends the audit event.
6. Commits durably, then issues its own signed result receipt binding the signature digest.

A repeated exact result returns the same terminal result. A different signature for the same operation ID is rejected.
Because consensus signatures are public output (not private key material), each authority retains the exact committed signature bytes with the terminal operation and can return them through authenticated result/status recovery. The signer must independently verify the recovered bytes against the exact canonical message and the receipt's signature digest before releasing them; a digest-only receipt is not a substitute for recovering the signature itself.

### Status

Each authority exposes an authenticated status lookup for the same operation ID. `ABSENT` is authoritative only when read from the primary after any accepted/in-flight handler is fenced or drained. A stale replica must never answer authoritative absence. Status responses are signed and bound to the request identity and authority sequence.

## 5. Signer-side protocol

```mermaid
sequenceDiagram
    participant S as Signer journal
    participant Q as Quorum coordinator
    participant A1 as Authority 1
    participant A2 as Authority 2
    participant A3 as Authority 3
    participant A4 as Authority 4
    participant K as Fenced key provider

    S->>S: Persist operation ID, digest, and pending state
    Q->>A1: RESERVE exact operation
    Q->>A2: RESERVE exact operation
    Q->>A3: RESERVE exact operation
    Q->>A4: RESERVE exact operation
    A1-->>Q: Signed RESERVED receipt after local commit
    A2-->>Q: Signed RESERVED receipt after local commit
    A3-->>Q: Signed RESERVED receipt after local commit
    A4-->>Q: Signed RESERVED receipt after local commit
    Q->>Q: Verify 3 distinct matching receipts
    Q->>K: Sign exact message with operation ID and fence epoch
    K-->>Q: Exact signature or authenticated operation status
    Q->>A1: COMMIT_RESULT exact signature
    Q->>A2: COMMIT_RESULT exact signature
    Q->>A3: COMMIT_RESULT exact signature
    Q->>A4: COMMIT_RESULT exact signature
    A1-->>Q: Signed RESULT_COMMITTED receipt
    A2-->>Q: Signed RESULT_COMMITTED receipt
    A3-->>Q: Signed RESULT_COMMITTED receipt
    A4-->>Q: Signed RESULT_COMMITTED receipt
    Q->>Q: Verify 3 distinct matching result receipts
    Q->>S: Persist terminal record
    S-->>S: Release signature to caller
```

Required order:

1. Generate one cryptographically random 256-bit operation ID and canonical request digest.
2. Persist that exact operation ID and pending request locally before network calls.
3. Submit the same request to all four authorities; retry only with the same ID and bytes.
4. Verify at least three matching `RESERVED` receipts against the locally pinned authority set.
5. Invoke the key provider only after the reservation quorum is verified.
6. Verify the returned signature against the validator key and exact message.
7. Submit the exact signature to the same authorities and verify at least three matching `RESULT_COMMITTED` receipts.
8. Persist the terminal local record and only then return the signature.

The authority receipt must bind at least: protocol/version, authority ID and key ID, authority-set version, chain ID, validator key, signer instance, owner epoch, fence epoch, operation ID, request digest, message digest, consensus tuple, phase, authority-local sequence/checkpoint, and (for result) the exact signature digest.

## 6. Crash, timeout, and retry rules

- **Before reservation:** query or retry the same operation ID. Never create a replacement ID for an ambiguous request.
- **One or two reservations:** no key invocation. Continue resolving the same ID; conflicting tuples remain blocked by each authority's durable reservation.
- **Three reservations, before key invocation:** resume only after re-verifying the stored receipts and current fence.
- **Key provider outcome unknown:** query the key provider by the same operation ID. If the provider cannot prove whether it signed, halt. Do not call it again blindly.
- **Signature exists, result quorum missing:** keep the signature private to the signer process/journal; retry result commitment with the same ID and exact signature. Do not return it to the caller.
- **Three result receipts committed, local persistence failed:** recover the same result from authority status and verify the signature digest before returning.
- **Authority unavailable or inconsistent:** fail closed; never fall back to local-only signing.
- **Restore or rollback suspected:** stop signing until the authority and signer checkpoints have been reconciled against independent monotonic evidence.

## 7. Fencing and key custody

A quorum check outside the key boundary is insufficient if an old process still possesses an exportable private key. Production signing therefore requires a key provider that atomically enforces the current owner/fence epoch and accepts the operation ID as an idempotency key.

The provider contract must expose:

- `sign(operationId, fenceEpoch, exactMessage)`;
- `getOperation(operationId)` with authenticated `NOT_FOUND / PENDING / COMPLETED` semantics;
- rejection of stale owner/fence epochs at the actual key boundary;
- durable result recovery after process restart;
- no alternate unguarded signing method in production mode.

A software key file controlled by the same compromised host cannot prove that a former process has lost access. Until an HSM, hardware-backed keystore, or equivalently isolated key boundary is selected and tested, production signing remains disabled.

## 8. Separate monotonic counters

Do not overload one counter for unrelated purposes:

| Counter | Meaning |
|---|---|
| `journalGeneration` | Version of the signer's canonical journal |
| `ownerEpoch` | Monotonic ownership-transfer generation |
| `fenceEpoch` | Key-provider fencing generation |
| `authoritySequence` | Monotonic sequence local to one authority |
| `authoritySetVersion` | Version of the pinned authority trust set |
| `consensusHeight/round` | Consensus anti-equivocation position |

Owner transfer increments owner/fence epochs under an auditable 3-of-4 policy. The key provider must reject the old epoch even if an old signer process is still running. Journal generation must never be reused as an ownership epoch.

## 9. Deployment boundary: phones and servers

- Each Witness authority is operated in a separate administrative/security domain with its own database, runtime identity, migration identity, backup policy, and receipt-signing key.
- Four HTTPS endpoints backed by one shared PostgreSQL database are one authority failure domain, not four.
- Four databases administered by one unrestricted cloud account are not fully independent.
- Validators communicate with authority HTTPS APIs; they never connect directly to PostgreSQL.
- Phones may join as observers, relays, or full nodes only after their resource and abuse policies pass. Phone admission does not grant Witness authority status or signing permission.
- A phone may be a validator only if its key custody, availability, fencing, and recovery properties meet the same signing gate as a server. Intermittent connectivity never permits bypassing Witness.

## 10. Migration boundary

The current `createPostgresWitnessSigningLedger()` is not silently reclassified as an authority-local ledger. Its receipt-bundle-before-commit transaction boundary must be redesigned or replaced for this topology. Preserve the existing adapter and schema until a migration plan proves compatibility and rollback.

No schema deletion, production database migration, endpoint deployment, authority-key rotation, Genesis change, consensus change, or economic change is part of this proposal.

## 11. Ordered implementation cards

| Card | Scope | Acceptance evidence |
|---|---|---|
| A. Freeze protocol vectors | Canonical operation/receipt bytes, state transitions, quorum intersection and conflict vectors | Cross-language golden vectors; malformed/duplicate/unknown-field rejection |
| B. Authority-local ledger | One authority's own reserve/result/status state machine and SQL transaction | Real PostgreSQL tests for concurrency, idempotency, conflicting tuples, rollback and crash recovery |
| C. Authority HTTPS API | mTLS endpoints for reserve, result, and authoritative status | Four separately instantiated services; each signs only its own post-commit state |
| D. Signer quorum coordinator | Stable operation IDs, receipt verification, checkpoint/recovery, exact retries | 3-of-4 succeeds; 2-of-4 fails; conflicting/duplicate receipts fail; restart recovers same operation |
| E. Fenced key provider | Operation-ID idempotency and owner/fence enforcement at key boundary | Old owner cannot sign after transfer; unknown provider outcome never causes blind re-signing |
| F. Journal/CLI integration | Mandatory guard in every `signOne()` path and CLI lifecycle | Tests prove no key call before intent quorum and no signature return before result quorum |
| G. Independent deployment test | Four separate DBs, operators/credentials, backup/restore and failover | Fault injection across all four services and independent restore; no shared failure domain |
| H. Security release review | Protocol, crypto, operations, key custody, recovery and branch controls | Independent review sign-off and exact-head CI; production enablement separately approved |

Dependencies: A precedes B–F. B and C precede D. E must be proven before F can be enabled for production. G and H are mandatory before any production signing. These cards are sequential where they share the operation-state contract; they must not be parallelized by file ownership alone.

## 12. Release gates

Do not enable production signing until all of the following are true:

- Four authority operators and independent failure domains are identified and tested.
- Authority-local state and signer-side quorum are separate, non-circular protocols.
- The key provider enforces fencing at the actual key boundary.
- First enrollment and ownership transfer require explicit, auditable approval.
- Crash/timeout/partition/failover/backup-restore fault injection passes against real PostgreSQL instances.
- The signer recovers only the same operation ID and never treats timeout as absence.
- Independent security review accepts the protocol and implementation.
- Exact-head CI, race tests, dependency scans, and deployment checks pass.

**Current decision:** keep Issue #206 open and all production signing disabled. This proposal is a basis for review, not evidence that any release gate has passed.


## 13. Review resolutions: recovery, receipt durability, and epoch binding

This section records the protocol-level decisions needed before implementation. It does not claim that the current runtime implements them.

### 13.1 Partial reservation and recovery

A one- or two-authority reservation is a durable safety lock, not an expiring lease. It must never be deleted or released merely because a timer elapsed, a client disconnected, or a majority cannot currently be reached.

A reservation may be superseded only by a **fenced ownership-transfer procedure** with all of these conditions:

1. An authenticated transfer authorization is approved by the configured governance/operator process and carries a strictly greater `ownerEpoch` and `fenceEpoch`. A transfer must not be inferred from a timeout or from authority unavailability.
2. The key provider atomically advances its active fence floor using compare-and-set and permanently rejects every request carrying an older epoch. The provider must also reject new operations from the old owner identity.
3. At least three of the four authorities durably record the new owner/fence epoch in their own local state before issuing signed transfer acknowledgements. Each acknowledgement binds the old and new epochs, authority-set version, transfer ID, and authorization digest.
4. The signer verifies three distinct transfer acknowledgements and the key provider's authenticated active-epoch result before creating any operation under the new owner.
5. Authorities reject delayed reserve/result requests carrying an epoch below their locally committed fence floor. The one authority that may remain behind cannot by itself form a 3-of-4 quorum with the old signer; it must synchronize before it can vote for new operations.
6. Any operation already accepted before transfer remains queryable by its original operation ID. It must be resolved as the exact same result or remain quarantined. Transfer never authorizes substituting a different message/signature for that operation ID.

If the key provider cannot prove that the old epoch is fenced, if fewer than three authorities durably acknowledge the transfer, or if any prior operation's outcome remains ambiguous at the key boundary, the validator remains **QUARANTINED**. Operator intervention may restore service only by completing the same auditable transfer/reconciliation procedure; it may not erase the reservation. There is no automatic expiry or administrative force-unlock.

### 13.2 Receipt durability and key rotation

The authority's durable transaction is the source of truth; a receipt is a reproducible attestation of that committed row, not a separate state transition.

- Persist the exact canonical receipt payload fields, authority key ID/version, operation ID, request digest, phase, and signature/result digest in the same durable transaction or in an append-only outbox transactionally coupled to it.
- After a crash between database commit and network response, the authority reloads the committed row and re-issues the same canonical payload under the same historical authority key version. Ed25519 signatures over identical bytes are deterministic; nevertheless, the stored key ID and canonical payload are authoritative and must be checked before re-issuance.
- Never sign a receipt for an uncommitted row. Never silently replace a receipt's key ID after rotation.
- Key rotation creates a new key ID and authority-set version for new statements. Historical public keys remain available for verifying already committed receipts. Revocation prevents new signatures under a compromised key; it does not rewrite historical rows or make an old signature trustworthy if compromise timing is unknown.
- If the historical private key is unavailable, the authority may return the exact stored signed receipt if persisted; otherwise it must report recovery failure and quarantine the operation. It must not fabricate a new receipt under a different key as though it were the original.
- Receipt recovery/status endpoints are authenticated and return the exact committed operation/result bytes needed by the signer. The signer re-verifies the canonical message and signature before releasing output.

### 13.3 Preflight must bind the expected ownership epoch

The current `witness-authority-preflight.js` and authority-state statement schema do not carry `ownerEpoch` and do not let the caller supply an expected `fenceEpoch`. Their current 3-of-4 agreement therefore proves agreement on observed state, not that the observed epoch is current.

The protocol v1 request and signed state payload must be extended (under a new protocol version; do not silently change the v1 wire schema) to bind:

- `ownerEpoch`: the expected monotonic owner generation;
- `expectedFenceEpoch`: the fence floor authenticated by the key provider/ownership control plane;
- the transfer/lease identifier and authority-set version that authorize those epochs.

The signer accepts preflight only if every counted statement matches the exact expected owner and fence epochs, and the ownership source and key provider independently confirm that those epochs are current. A 3-of-4 quorum agreeing on an older epoch is rejected. The key provider must still atomically enforce the fence at the actual key operation; preflight is an additional check, not a replacement.

### 13.4 Disagreement and quarantine rules

- A stale, lagging, revoked, or conflicting authority is not allowed to have its durable reservation overwritten by majority vote.
- If three authorities agree and the fourth reports a conflicting durable operation, the signer may proceed only for the exact operation whose three receipts match and only if the conflict is demonstrably unrelated; otherwise quarantine the validator/tuple and require operator review. No conflict is resolved by deleting data.
- A response from a replica cannot establish `ABSENT`. Authoritative absence requires a primary read after in-flight handlers for the relevant identity/epoch have been fenced or drained.
- An authority restored from backup must remain non-voting until its monotonic sequence, fence floor, authority-set version, and operation log are reconciled against independent evidence. A database restore alone is not proof of freshness.
- Unknown fields, duplicate authorities, mismatched key IDs, stale epochs, malformed canonical bytes, or non-identical operation/result bindings fail closed.

### 13.5 Quorum safety assumptions

The 3-of-4 intersection argument is conditional, not unconditional. It assumes:

1. At most one authority is Byzantine for the operation under consideration.
2. Every honest authority durably enforces one reservation per consensus tuple and refuses conflicting operation identities.
3. Honest authority storage is rollback-resistant, or a restored authority is prevented from voting until independently reconciled.
4. Authority operators, credentials, signing keys, databases, backups, and control planes are meaningfully independent.
5. The key provider atomically enforces owner/fence epochs and operation-ID idempotency.
6. The signer never lowers the threshold and never releases a signature before a matching result quorum.

If any assumption is not established, the system must stop signing; quorum arithmetic alone does not compensate for correlated administration, rollback, or an unfenced key.

## 14. Implementation compatibility notes

The epoch additions above are a **new wire-protocol version**. Existing `SNN-WITNESS-AUTHORITY-STATE-v1` payloads and their canonical signatures must remain verifiable as historical v1 records. Implement v2 as a separate schema/domain separator and add cross-version negative tests; do not mutate v1 field lists in place.

Before implementation, freeze golden vectors for (a) exact canonical request bytes, (b) authority state statement v2, (c) reservation/result receipts, (d) transfer authorization and acknowledgements, and (e) stale-epoch, duplicate-authority, partial-reservation, key-rotation, and restore/rollback rejection cases.

No database migration, runtime endpoint, key-provider, journal, signer CLI, or production activation is included in this document-only change.
