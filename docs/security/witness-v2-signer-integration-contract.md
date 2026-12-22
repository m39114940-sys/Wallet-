# Witness v2 signer integration contract

Status: implementation contract; not a production enablement approval.

This document defines the required signer-side ordering and recovery rules for the approved four-authority Witness v2 design. It records verified repository boundaries and the implementation gates that remain. It does not claim that the signer currently enforces this flow.

## Current implementation boundary

The repository currently has separate building blocks:

- `node/witness-authority-postgres-local-store.js` provides authority-local reservation, intent/result transitions, status lookup, and audit-chain verification.
- `node/witness-authority-preflight.js` obtains challenge-bound signed state statements from four pinned authorities, verifies a 3-of-4 quorum, and requires the bound high-water checkpoint store for load and commit. The injected anchor is an interface; this repository state does not prove that it is backed by an independent rollback-resistant device or service.
- `node/witness-authority-highwater-store.js` is a record-bound signer-side checkpoint store over an injected `read()` / `compareAndSet()` anchor. Each of the four authority records binds authority ID, authority key ID, authority-set version, statement sequence, and the hash of the exact canonical state payload. It rejects missing or deleted state after initialization, rollback, replay, same-sequence equivocation, key/version/identity changes, and failed or uncertain compare-and-set results. With an independently trusted prior state it detects a stale anchor restore. It is now a required input of the preflight coordinator, which persists bound records instead of integer-only maps and fails closed on load or commit failure. It is not yet wired into the signer journal or CLI, and the anchor interface is not proof of a deployed monotonic trust anchor.
- `node/witness-authority-transition-expectation.js` derives INTENT and result receipt expectations. INTENT derivation accepts only the exact quorum object privately marked by the preflight module.
- `node/witness-v2-intent-authorization.js` is a fail-closed orchestration gate for all-four reservation, fresh signed preflight, internal INTENT derivation, independent verification of returned signed INTENT receipts, and durable checkpointing. It deliberately stops before key invocation.
- `node/witness-v2-key-invocation.js` is an isolated at-most-once key-call gate. It verifies the saved INTENT quorum and exact message digest, persists KEY_INVOCATION_SUBMITTING before calling a provider with the immutable operation / operation ID / request digest / fence epoch, validates the returned Ed25519 signature, then requires RESULT authorization to succeed before releasing the signature. It refuses to invoke again after an unknown outcome. This is not provider-side idempotency and cannot recover an ambiguous provider result by itself.
- `node/witness-v2-result-authorization.js` is a separate post-signature gate. It independently verifies the validator signature against the exact message, verifies the persisted INTENT receipt quorum, derives the RESULT expectation from the exact signature bytes, binds retries to the same operation ID and signature digest, independently verifies returned RESULT receipts, and persists RESULT_SUBMITTING / RESULT_QUORUM_COMMITTED checkpoints.
- `node/witness-independent-quorum-coordinator.js` collects and verifies signed transition receipts and persists coordinator checkpoints. Both public transition methods require private provenance capabilities: INTENT is minted only by the verified preflight/reservation gate, and RESULT only by the post-signature gate after it verifies the exact validator signature and durable operation checkpoint. Direct callers and caller-created lookalike objects are rejected before coordinator side effects. The coordinator derives RESULT expectations from the verified saved INTENT evidence and exact signature bytes; a caller-supplied expectation is never authoritative.
- Coordinator checkpoint writes now require the persistence callback to return exactly `true`. A thrown, false, or otherwise ambiguous acknowledgement fails closed. The signer-side operation checkpoint gates use the same explicit-success contract.
- `node/validator-signer-journal.js` still uses the legacy optional single-Witness interface. It persists a local intent before invoking `signMessage(message)`, and blocks a recovered unresolved intent with `SIGNER_KEY_INVOCATION_OUTCOME_UNKNOWN`. It does not require the four-authority v2 flow; in Witness v2 mode it serves startup reconciliation and history, not signing.
- `node/witness-v2-signer-runtime.js` composes the INTENT -> key invocation -> RESULT pipeline with the durable startup-evidence gate, a durable file checkpoint/replay store (`node/witness-v2-file-checkpoint-store.js`), and a replay refusal keyed by chain, validator, height, round, and operation type. It signs only after `restore()` succeeds.
- `node/signer-cli.js` now has an explicit Witness v2 mode (`--witness-v2-module`) that loads operator-supplied four-authority gates and routes every signature through the runtime. The legacy single-witness journal path remains an explicit test-only opt-in and is still refused in production.
- `RemoteValidatorSignerService` uses the injected runtime when present and fails closed with no signature on runtime refusal. The legacy prototype wrapper `node/witness-v2-signing-gate.js` remains excluded.

The gates are wired end-to-end through the runtime for explicit v2 deployments, but production activation is still gated on a deployed independent monotonic anchor, four separately operated authorities, provider-side idempotency/fencing, fault-injection evidence, and independent security review.

## Required operation identity

Before any network request, the signer must durably create one operation identity and immutable request binding:

- 256-bit random `operationId`.
- Canonical operation fields: chain ID, validator public key, signer instance ID, consensus operation type, height, round, message digest, and fence epoch.
- `requestDigest` computed from the canonical, domain-separated operation tuple.
- The exact message bytes whose digest is bound by the operation.

Every retry, status query, reservation, preflight, intent, key-provider call, result, and recovery attempt must refer to this same operation ID and digest. A changed message, consensus tuple, validator identity, signer instance, or fence epoch is a different request and must be rejected rather than silently re-bound.

## Mandatory signing sequence

1. **Durable local preparation.** Persist the operation ID, request digest, exact consensus tuple, message digest, and signer instance/fence identity before network access.
2. **Reservation fan-out.** Attempt reservation at all four configured authorities using the exact same operation ID and request digest. Each authority must durably bind the operation to its local journal before reporting RESERVED.
3. **Reservation reconciliation.** Treat timeout, connection loss, and lost commit acknowledgement as UNKNOWN. Query/retry only with the same operation ID and digest. Never infer NOT_FOUND from a transport error. Any identity, digest, fence, phase, or database-integrity conflict is fatal.
4. **Fresh signed preflight.** After reservation, issue a fresh random challenge to the four authorities. Require at least three distinct, pinned authority identities to return valid signed statements binding the challenge, operation, authority-set version, current generation/digest, fence epoch, ACTIVE signer status, and RESERVED phase. Verify every response that arrived; a conflicting fourth response is not discarded to manufacture a quorum.
5. **Independent high-water commit.** Compare each statement sequence with the previously trusted high-water state and persist the new high-water values with atomic compare-and-swap in a trust domain independent of the four authority databases and their backup/restore domains. If the CAS result is uncertain, stop and reconcile the same operation; do not continue to key use.
6. **Internal INTENT derivation.** Derive the INTENT receipt expectation inside the signer from the exact verified preflight quorum. Do not accept caller-provided predecessor generation, journal digest, authority IDs, or `expectedReceipt`.
7. **Intent quorum.** Commit the derived INTENT transition at authorities. Verify at least three distinct pinned signatures and persist the exact signed receipt evidence and operation binding in the signer checkpoint before any private-key invocation.
8. **Key-provider invocation.** Invoke the key provider only after a verified, durably checkpointed 3-of-4 INTENT certificate. The provider API must accept the same stable operation ID and enforce idempotency and the current owner/fence epoch at the key boundary. Merely storing an operation ID in the signer process is not provider idempotency.
9. **Result derivation and quorum.** Verify the returned signature against the validator public key and exact message bytes. Derive the result expectation internally from the persisted verified INTENT transition and the hash of the exact signature bytes. Commit and verify a 3-of-4 result quorum, persist the complete evidence, and only then release the signature to consensus.
10. **Recovery.** On restart, verify the external high-water anchor, signer checkpoint, authority identities, full audit histories, operation phase, and signed receipt evidence. Recovery must not create a new operation ID or invoke the key again when the provider outcome is unknown.

## Failure semantics

| Condition | Required behavior |
| --- | --- |
| Fewer than 3 valid authorities | No key invocation; fail closed |
| 3 matching + unavailable fourth | May proceed only if all received evidence verifies and independent high-water persistence succeeds |
| Conflicting or invalid fourth response | Reject the round; do not select a convenient subset |
| Reservation timeout / lost COMMIT acknowledgement | UNKNOWN; reconcile the same operation ID and digest |
| Preflight timeout / invalid signature / stale sequence | No INTENT and no key invocation |
| High-water CAS conflict or uncertain result | Stop; reconcile against the independent anchor |
| INTENT quorum absent or checkpoint not durable | No key invocation |
| Key provider outcome unknown | Do not blindly invoke again; reconcile using provider-side idempotency/status or require controlled operator recovery |
| Result quorum or final checkpoint uncertain | Withhold signature; reconcile the same operation |
| Restored older database or signer backup | Reject unless independent monotonic anchor proves the restored state is current |

Availability errors may be excluded from quorum only when explicitly allowlisted. Unknown error codes and all integrity/identity/phase/signature failures must remain fatal.

## Trust-anchor requirements

A normal PostgreSQL row, local file, database backup, or signer journal is not an independent monotonic anchor. The selected deployment must provide:

- monotonic state or an atomic compare-and-swap primitive;
- authenticated, access-controlled reads and writes;
- separation from the authority database administrators and backup/restore domain;
- anti-rollback behavior across host and database restoration;
- durable operation-ID idempotency for checkpoint updates;
- auditable ownership, recovery, key rotation, and outage procedures.

A TPM NV counter, suitably configured HSM, or independently administered remote monotonic service may be evaluated as deployment options. None is considered implemented or selected by this document. A software callback without a proven backing store does not satisfy this requirement.

## Key-provider boundary

The current `signMessage(message)` callback has no operation ID or fence argument. The v2 signer must not claim exactly-once key execution until the provider boundary supports:

- stable operation ID and exact message digest;
- owner/fence epoch enforcement at the key service;
- idempotent replay of the same operation ID and digest;
- rejection of the same operation ID with a different digest;
- queryable outcome after timeout or process crash;
- non-exportable key custody where required by the deployment threat model.

If the provider cannot answer whether an invocation completed, the safe behavior is to withhold the signature and halt that operation. Automatically retrying can produce a second signing action with an unknown first outcome.

## Required production-entry integration

- The signer CLI and remote signer service now require an injected v2 runtime for the v2 path; the legacy journal path stays refused in production. The remaining deployment prerequisites are listed under merge and activation gates.
- Make the v2 coordinator a required dependency of every production signing entry point.
- Remove caller control over INTENT/RESULT receipt expectations and preflight evidence.
- Keep test-only or explicitly non-production legacy paths clearly separated; production configuration must fail closed if v2 dependencies are absent.
- Preserve existing journal and consensus behavior unless a separately reviewed migration changes it.
- Do not activate production signing, alter Genesis, consensus, economics, or network launch settings as part of this integration.

## Acceptance and fault-injection matrix

The integration is not complete until automated tests cover:

1. Reservation outcomes of 0/4, 1/4, 2/4, 3/4, and 4/4, including one unavailable authority and conflicting fourth evidence.
2. Repeated reservation with same ID/digest; rejection of changed digest or changed operation tuple under the same ID.
3. Fresh challenge binding, duplicate authority identity, wrong authority-set version, stale sequence, and same-sequence/different-state evidence.
4. High-water compare-and-swap races, lost acknowledgements, unavailable anchor, and restore of an old anchor/database/signer backup.
5. Crash before INTENT, after 3/4 INTENT, immediately before key invocation, during key invocation, after key completion, and during RESULT quorum.
6. Proof that the key provider is never called before verified and durable 3/4 INTENT.
7. Provider idempotency for same ID/same digest and rejection for same ID/different digest; owner/fence epoch changes.
8. Lost PostgreSQL COMMIT acknowledgement and stale replica routing; retries/status must remain pinned to authoritative primary and same operation.
9. Tampered, truncated, reordered, or rolled-back audit history and mismatched signer checkpoint.
10. CLI and every production signer entry reject legacy single-Witness configuration and missing v2 trust-anchor/provider dependencies.

## Merge and activation gates

Wiring the runtime does not authorize production activation: the durable file store is still a local store, the injected gates still depend on deployed four-authority infrastructure, and provider idempotency/fencing plus independent review remain open.

This document does not authorize merging stacked security PRs or enabling production signing. Merge requires exact-head CI success, independent code review, and resolution of branch dependency order. Production activation additionally requires a concrete deployed trust anchor, provider-side idempotency/fencing, end-to-end fault-injection evidence, and an explicit owner approval.
