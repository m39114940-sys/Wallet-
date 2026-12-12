# Signer anti-rollback witness contract

**Status:** contract plus provider-neutral pinned HTTPS client; independent witness server and signer integration remain unimplemented.

**Wire API:** see [External signer witness HTTPS API](signer-witness-http-api.md). Client implementation: `node/signer-anti-rollback-witness.js`; focused contract tests: `tests/signer-anti-rollback-witness.test.js`. The client rejects unknown fields in successful response envelopes and nested receipt identities, so an adapter cannot silently extend or reinterpret the authenticated response schema.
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

The signer must never treat a timeout as proof that advance failed. It must re-read and compare exact values before continuing.

**Digest definition for the startup gate:** the witness `journalDigest` must be the SHA-256 of the canonical signer-history projection returned by `ValidatorSignerJournal.historySnapshot().stateDigest` (version, chain ID, validator public key, and all journal records in deterministic tuple order). It is not the hash of an arbitrary transport response or a caller-supplied digest. The adapter must derive it from the durable journal state using the same canonical encoding as the signer, and the signer must compare it to the independently read witness state.

## 5. Safe local write and witness ordering

1. Validate the exact signing envelope and current state.
2. Write the next canonical journal to a temporary file, fsync it, atomically replace the journal, and fsync the directory.
3. Compute the digest from the exact bytes now on disk.
4. Advance the external witness with compare-and-set from the previously verified generation/digest.
5. Verify the returned receipt, or perform an authenticated read if the response was lost.
6. Only after the write-ahead intent is locally durable and externally witnessed may the signer invoke the private-key provider.
7. Persist the signed result locally and advance the witness again before reporting completion.

If local write succeeds but witness advancement fails or is ambiguous, the signer enters a persistent faulted state and performs no private-key operation for that intent. If a signature was already produced but the final witness update is ambiguous, the result remains unknown; a different request for that tuple is forbidden. Recovery reconciles exact local and witness state.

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

The current local signer journal and remote signer CLI do not implement this contract. This document is not evidence of anti-rollback protection or production readiness.


## Startup integration gate (implemented as a fail-closed provider contract)

`reconcileSignerStartup()` now requires the provider method
`readSignerAntiRollbackWitness({ chainId, validator, signerDigest })`.
For an existing signer, the returned state must be enrolled and match the
validator identity, the proof's `signerGeneration`, and the complete local
history's canonical `signerDigest`. The gate re-reads this independent state
before authorizing startup and rejects any concurrent change.

This is orchestration enforcement only. The client in
`node/signer-anti-rollback-witness.js` is provider-neutral; the repository still
does not ship the independent witness server/backend or connect journal writes
to witness compare-and-set. Do not claim full anti-rollback protection until the
provider and signing lifecycle are integrated and fault-tested.
