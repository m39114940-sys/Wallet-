# Signer anti-rollback witness contract

**Status:** contract, provider-neutral pinned HTTPS client, reference service, and signer integration (`ValidatorSignerJournal` with `witness`, `attachWitness()`, and the required signer CLI options in section 12). A selected independent production backend and the operation-ID protocol in section 11 remain unimplemented.

**Wire API:** see [External signer witness HTTPS API](signer-witness-http-api.md). The storage-level requirements for durable operation reservation, terminal outcomes, and delayed-request fencing are detailed in [Witness operation ledger backend contract](witness-operation-ledger-backend-contract.md). Client implementation: `node/signer-anti-rollback-witness.js`; focused contract tests: `tests/signer-anti-rollback-witness.test.js`. The client rejects unknown fields in successful response envelopes and nested receipt identities, so an adapter cannot silently extend or reinterpret the authenticated response schema.
**Scope:** first enrollment, signer-journal freshness, and rollback detection for the remote validator signer.
**Non-goals:** selecting a vendor, deploying a witness service, changing consensus, or enabling production signing.

## 1. Security objective

The signer must distinguish: (1) genuine first enrollment; (2) an enrolled signer with its expected journal; (3) an enrolled signer with a missing journal; (4) a valid but older restored snapshot; (5) identity mismatch; and (6) unavailable, stale, unauthenticated, or inconsistent witness state.

Only the first state may initialize an empty journal. States 3–6 must halt signing. A local checksum, file lock, directory permission, or marker stored beside the journal does not prove freshness against rollback of that same storage domain.

## 2. Required trust boundary

The witness MUST be independent of the signer journal's rollback domain. It must not be a second file in the same data directory, a second file on the same restorable volume, or metadata included in the same snapshot/backup set.

The witness service and its credentials require a separate administrative boundary. The durable witness key is the validator identity `(chainId, validatorPublicKey)`, so replacement signer processes cannot create parallel records for the same validator. mTLS authorization is narrower and binds the provisioned `(chainId, validatorPublicKey, signerInstanceId)` tuple. A signer process must not be able to silently replace the witness trust root or enroll a different validator identity.

A candidate implementation may use a separately administered append-only witness service or a hardware-backed monotonic primitive, but the concrete backend must prove durable compare-and-set semantics, authenticated responses, and behavior under crash, restore, partition, and failover. A generic database row or object-store ETag is not sufficient until its consistency and recovery semantics are validated for the selected deployment.

## 3. Minimal witness state

For each validator identity `(chainId, validatorPublicKey)`, the witness maintains the active `signerInstanceId`; `status` (`enrolled` or `revoked`); monotonically increasing journal `generation`; `journalDigest` for exact canonical journal bytes; `lastCommittedSequence`; and an audit reference plus authenticated update receipt. The active signer instance is an ownership attribute, not part of the durable validator key.

The validator identity is stable across signer-process replacement. The active signer-instance owner must not change through ordinary read, enrollment, or journal-advance calls: the current reference service rejects a different instance with `WITNESS_OWNER_MISMATCH`. A future handoff requires a separate independently authorized, monotonic ownership-epoch/CAS protocol and key-boundary fencing. Validator public-key rotation remains a separate chain-governed enrollment, not an in-place rewrite.

## 4. Required operations

### 4.1 Read

`read(identity)` returns authenticated, freshness-checked witness state. An unknown identity returns explicit `UNENROLLED`, not an empty journal. An enrolled identity returns its exact generation, sequence, and digest. Revoked identities cannot sign. Network errors, stale replicas, invalid attestations, and ambiguous responses fail closed.

### 4.2 First enrollment

`enroll(identity, expectedAbsent, initialJournalDigest, approval)` is a linearizable create-if-absent operation.

- Requires an auditable operator approval/ceremony and proves the public key belongs to the intended Genesis validator.
- Creates generation 0 and anchors the canonical empty-journal digest.
- Exact repetition is idempotent and returns the same receipt.
- A different key, chain, signer instance, or initial digest is rejected.
- The signer creates its empty local journal only after verifying the successful enrollment receipt.
- If the witness says the identity is already enrolled while the local journal is absent, startup halts; it must not re-enroll.

Enrollment must not be inferred merely because the local journal file is absent.

### 4.3 Advance

`advance(identity, expectedGeneration, expectedDigest, nextGeneration, nextDigest)` is a linearizable compare-and-set.

- The next generation is exactly previous generation plus one.
- Expected generation and digest must match witness current state.
- New digest covers exact canonical journal bytes after durable local write and directory fsync.
- Exact duplicate advance is idempotent.
- Stale generation, unexpected digest, skipped generation, or conflicting update is rejected.
- Receipt binds identity, old/new generations, old/new digests, and witness audit sequence.

### 4.4 Digest-only update (intent → signed)

`updateDigest(identity, expectedGeneration, expectedDigest, nextDigest)` is a linearizable compare-and-set that changes **only** the journal digest. Decided in issue #206 (option 2): `generation` keeps counting journal records, so startup reconciliation (`signerGeneration === signerRecordCount`) stays unchanged, while the `intent → signed` transition, which does not add a record, still gets its own witnessed receipt.

- `generation` is unchanged; `nextDigest` must differ from `expectedDigest`.
- Allowed only when the last witnessed operation was an `advance` (one digest update per intent; never directly after enrollment).
- A new `advance` is refused with `WITNESS_DIGEST_UPDATE_PENDING` while the previous intent is not settled by its digest update.
- Exact retry is idempotent; a different `nextDigest` for the same expected state is `WITNESS_CAS_CONFLICT`; a second update for the same intent is `WITNESS_DIGEST_UPDATE_NOT_ALLOWED`.

Audit sequence is deterministic: enrollment = 1, `advance` to generation *g* = 2*g*, `updateDigest` at *g* = 2*g* + 1. A state whose `lastCommittedSequence` is neither 2*g* nor 2*g* + 1 (or 1 at generation 0) is invalid. The client verifies receipts against these exact positions.

The signer must never treat a timeout as proof that advance failed. Under the current protocol, a read-back of the prior state is not proof that the timed-out request cannot commit later. The signer must halt and preserve the exact request context; automatic resolution is prohibited until the operation-ID/status protocol in section 11 is implemented end to end.

## 5. Safe local write and witness ordering

1. Validate the exact signing envelope and current state.
2. Write the next canonical journal to a temporary file, fsync it, atomically replace the journal, and fsync the directory.
3. Compute the digest from the exact bytes now on disk.
4. Advance the external witness with compare-and-set from the previously verified generation/digest.
5. Verify the returned receipt, or perform an authenticated read if the response was lost.
6. Only after the write-ahead intent is locally durable and externally witnessed may the signer invoke the private-key provider.
7. Persist the signed result locally and record it with the digest-only `updateDigest` (generation unchanged) before reporting completion.

If local write succeeds but witness advancement fails or is ambiguous, the signer enters a persistent faulted state and performs no private-key operation for that intent. If a signature was already produced but the final witness update is ambiguous, the result remains unknown; a different request for that tuple is forbidden. Recovery requires terminal resolution of the original operation ID; the current implementation cannot safely automate this and requires operator-controlled halt/recovery.

This ordering prefers safety over availability. A crash between local write and witness advancement may require operator recovery; it must never cause automatic reset or a conflicting signature.

## 6. Startup state machine

| Local journal | Witness | Required startup result |
| --- | --- | --- |
| Absent | Explicit `UNENROLLED`, approved enrollment | Permit first enrollment only; signing stays disabled until receipt and empty journal are durable. |
| Present, matching digest | Enrolled, same identity/generation/digest | Continue to node-chain reconciliation; this alone does not enable signing. |
| Absent | Enrolled | Halt: journal loss or rollback. |
| Present, older/different digest | Enrolled | Halt and preserve evidence. |
| Present | Witness unavailable, stale, or unauthenticated | Halt. |
| Present | Identity mismatch or revoked | Halt. |
| Any | Unexpected generation/sequence regression | Halt and raise a security incident. |

The witness check is necessary but not sufficient. Before any new signature, the node must also complete three-way reconciliation among its V2 safety journal, replay-verified chain, and signer history, then persist a receipt bound to all three.

## 7. Recovery and backup

- Backups may include the signer journal and witness evidence, but restoring a backup must never roll back the witness.
- Restore first occurs on an isolated host with signing disabled.
- If restored journal digest equals current witness digest, proceed to chain reconciliation.
- If the restored journal is older, newer, missing, or inconsistent, halt. Never decrement the witness, overwrite it from backup, or create fresh enrollment.
- Recovery from a local-write/witness-update interruption requires a documented, dual-controlled procedure proving which exact transition committed. No generic `--reset`, `--force`, or `--initialize` flag may bypass this.
- Preserve original journal, lock, backups, receipts, and logs read-only as evidence.

## 8. Required tests (new behavior only)

Do not duplicate existing envelope, signature, TLS, or local anti-equivocation tests. Add focused tests for:

1. First enrollment succeeds only with authenticated create-if-absent receipt.
2. Exact repeated enrollment is idempotent.
3. Missing journal after enrollment halts.
4. Valid older journal snapshot fails digest/generation comparison.
5. Witness unavailable, stale, revoked, wrong-identity, or invalidly authenticated halts.
6. Local write succeeds but witness CAS fails: provider is never called.
7. Witness CAS succeeds but response is lost: exact read-back resolves outcome without advancing twice.
8. Crash between intent persistence and witness advancement halts safely.
9. Crash after witness advancement but before signature leaves only the exact intent recoverable.
10. Crash after signature persistence but before final witness advancement never permits a conflicting tuple.
11. Concurrent advances with the same expected generation have exactly one winner.
12. Restoring a backup cannot roll back witness generation.

## 9. Implementation gates

Before implementing an adapter, explicitly choose and document: witness backend and independent trust root; linearizability/consistency and authenticated read semantics; signer-instance identity provisioning/revocation; operator approval and dual-control enrollment; ambiguous compare-and-set behavior; and availability, backup, restore, and incident runbooks.

The signer journal and remote signer CLI now implement the signer side of sections 5 and 6 (see section 12). Without a selected, independently operated backend that proves section 2 and section 11, this is not evidence of anti-rollback protection or production readiness.


## 10. Receipt authentication boundary clarification

The current provider-neutral client computes `receiptId` as a deterministic SHA-256 commitment over the receipt fields. This detects malformed or mismatched fields and provides a stable audit identifier, but it is **not a digital signature, MAC, or independently verifiable server attestation**. Never describe `receiptId` alone as cryptographic proof that the witness committed an operation.

In the current client transport, response authenticity is supplied by the authenticated HTTPS channel: the signer presents its dedicated mTLS client identity, and the client pins the witness server SPKI fingerprint. The selected service must additionally guarantee linearizable state transitions and fresh authenticated reads; the client cannot establish backend consistency or prevent a malicious/compromised pinned service from lying. If receipts must be independently retained and verified outside the live TLS session, the chosen backend must add a signed receipt format with a pinned/rotatable signing key, explicit algorithm and key ID, canonical signed payload, expiry/sequence rules, and revocation/rotation policy. Do not silently treat the current hash receipt as that mechanism.

## 11. Ambiguous CAS outcomes require terminal operation identity

A read-back that observes the old generation immediately after a client timeout is **not** sufficient to conclude that the timed-out advance did not commit. The original request may still be executing, may be queued behind a partitioned/failing replica, or may commit after the read. Retrying with a new operation identity can then create a second transition or leave the signer unable to determine which state is authoritative.

The wire/backend contract MUST therefore give every state-changing request a caller-generated, cryptographically random `operationId` (at least 128 bits of entropy) that is stable across retries of that exact logical operation. The idempotency key is scoped to the validator identity and operation type.

The backend MUST durably retain an operation record with:
- validator identity and active signer-instance identity;
- operation type and `operationId`;
- the complete canonical request digest, including expected generation/digest and proposed next generation/digest;
- a terminal outcome (`COMMITTED` with the exact resulting receipt, or `REJECTED` with a stable reason);
- the resulting generation/digest and monotonically ordered audit sequence when committed.

Required semantics:

1. **Single assignment:** an `operationId` can bind to exactly one canonical request digest. Reuse with different bytes is rejected as `OPERATION_ID_CONFLICT`.
2. **Linearizable submission:** acceptance, conflict detection, state transition, and terminal operation record are one durable serializable transaction.
3. **No visible pending ambiguity:** if the service exposes `PENDING`, it must provide an authenticated status query and MUST prevent any later conflicting operation for that validator until the pending operation is terminal. The signer stays faulted and cannot call the key provider while pending.
4. **Exact retry:** retrying the same `operationId` and same request digest returns the same terminal outcome and receipt; it must never apply the transition twice.
5. **Status resolution:** `getOperation(operationId)` is an authenticated, freshness-checked read from the same consistency domain as the CAS. It returns `NOT_FOUND` only when the backend can guarantee that no accepted/in-flight request with that ID can commit later. A merely lagging replica cannot return authoritative `NOT_FOUND`.
6. **Fencing:** once an operation is terminally rejected, it can never later commit. Once committed, its exact receipt/result remains queryable across restart, failover, backup restore, and retry.
7. **Retention:** operation records or compact cryptographic tombstones must be retained for at least the full lifetime of the validator key and all backups that could be restored. Garbage collection must not make an old operation ID reusable.
8. **Signer recovery:** after timeout, the signer queries the same operation ID until it obtains an authenticated terminal result. It verifies the exact request digest and resulting generation/digest. If the service cannot prove a terminal result, the signer remains fail-closed; it must not create a replacement operation ID or call the key provider.

For intent advancement, the signer must resolve the intent operation to `COMMITTED` before invoking the private-key provider. For signed-state advancement, it must resolve the final operation to `COMMITTED` before returning the signature. The operation receipt must bind the old/new generation and journal digests as well as the operation ID.

### Required additional tests

13. A CAS request times out while still queued; an immediate read reports the prior generation; the queued operation later commits. The signer must remain blocked and resolve the original operation ID, never assume failure.
14. Exact retry after commit returns the original receipt and does not increment generation twice.
15. Reuse of an operation ID with a different request digest is rejected.
16. A stale replica cannot return authoritative `NOT_FOUND` for an in-flight operation.
17. Terminal rejection is fenced against delayed commit after failover.
18. Operation status and tombstones survive backend restart, replica failover, and backup/restore.
19. Two signer processes racing on one validator cannot resolve one another's operation IDs or bypass the active signer-instance fence.

**Implementation gate:** the current provider-neutral client and reference service do not, by themselves, prove these backend guarantees. Do not claim this section is implemented until the selected independent backend demonstrates the semantics under fault injection and the signer integration consumes them. This is a protocol requirement, not a substitute for production implementation.


## 12. Signer integration (signOne and CLI)

`ValidatorSignerJournal` accepts an optional `witness` client (`createRemoteSignerWitnessClient`). The remote signer CLI always configures one.

**Attachment (startup, section 6).** `attachWitness()` reads the witness and requires: identity match; status `enrolled`; `generation` equal to the local record count; `journalDigest` equal to `computeSignerJournalDigest(state)` (the same digest returned as `stateDigest` by `historySnapshot()` and used by startup reconciliation); and a settled `lastCommittedSequence` (1 at generation 0, otherwise 2g+1). Otherwise it throws `SIGNER_WITNESS_UNAVAILABLE`, `SIGNER_WITNESS_UNENROLLED`, `SIGNER_WITNESS_REVOKED`, `SIGNER_WITNESS_IDENTITY_MISMATCH`, `SIGNER_WITNESS_DIGEST_UPDATE_PENDING`, or `SIGNER_WITNESS_JOURNAL_MISMATCH`. Until attachment succeeds, `sign()` fails with `SIGNER_WITNESS_NOT_ATTACHED` before writing anything.

**signOne ordering (section 5).**
1. Persist the write-ahead intent locally (fsync file and directory).
2. `advance(g → g+1)` with the digest of the persisted journal. Any failure or timeout sets a persistent fault (`SIGNER_WITNESS_ADVANCE_FAILED`); the key provider is never called.
3. Invoke the key provider. A provider failure after a witnessed advance faults the journal (`SIGNER_WITNESS_INTENT_UNSETTLED`).
4. Persist the signed record locally.
5. `updateDigest` at generation g+1. Failure faults the journal (`SIGNER_WITNESS_DIGEST_UPDATE_FAILED`) and the signature is withheld.

An exact replay of an already settled record returns the stored signature without a witness transition. No outcome is resolved automatically: after any fault the operator follows the dual-controlled recovery in section 7, and the next start halts on the mismatch or pending state.

**CLI options (required).** `--signer-instance-id`, `--anti-rollback-witness-endpoint` (HTTPS origin), `--anti-rollback-witness-fingerprint` (pinned server SPKI SHA-256), `--anti-rollback-witness-identity` (encrypted identity file; passphrase in `SNN_WITNESS_CLIENT_IDENTITY_PASSPHRASE`). The witness client identity must differ from the signer server, signer client and validator peer TLS identities. The witness is attached after the journal opens and before chain reconciliation; reconciliation's `signerInstanceId` must equal `--signer-instance-id`. With `--initialize-signer-journal`, the witness must already hold the operator-approved enrollment at generation 0 with the canonical empty digest; the CLI never calls `enroll`.

Tests: `tests/validator-signer-witness.test.js` (contract tests 4, 5 [unavailable, unenrolled], 6, 8, 9, 10 and 12 against the reference service), `tests/signer-cli.test.js`, `tests/signer-cli-integration.test.js`. `node/signer-anti-rollback-witness.js` is allow-listed in `tests/production-signer-boundary.test.js`; that is a security-review decision.
