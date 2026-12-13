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
