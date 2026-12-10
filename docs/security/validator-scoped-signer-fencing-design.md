# Validator-scoped signer fencing design

**Status:** design proposal only; not implemented or approved for production.
**Scope:** close the signer-instance isolation gap in the provider-neutral witness service.
**Non-goals:** changing consensus, Genesis, validator membership, key material, or Mainnet activation.

## 1. Finding

The current witness service derives its record key from:

`(chainId, validatorPublicKey, signerInstanceId)`.

Consequently, two instances using the same validator key but different `signerInstanceId` values address different records. Each can independently enroll and advance its own generation. The existing per-identity compare-and-set therefore prevents conflicting updates only within one signer-instance identity; it does not establish one active signer for a validator.

The current in-memory tests exercise concurrency on one identity. They do not prove cross-instance exclusion.

## 2. Required invariant

For each pair `(chainId, validatorPublicKey)`, there MUST be exactly one authoritative signer ownership record. Every signing authorization must be bound to the current monotonically increasing ownership epoch. A request from a prior owner or prior epoch must fail closed, even if its instance-specific journal remains internally valid.

The invariant must survive concurrent enrollment, duplicate requests, process pauses, host restart, network partitions, backend failover, and backup restoration. Wall-clock lease expiry alone is not an acceptable fencing mechanism.

## 3. Canonical record and storage boundary

Use one validator-scoped storage key derived from the canonical tuple:

`(chainId, validatorPublicKey)`.

The authoritative record should contain, at minimum:

- schema/version and exact chain ID / validator public key;
- state: `unenrolled`, `active`, or `revoked`;
- current signer instance ID;
- monotonically increasing ownership epoch (never reused or decremented);
- current signer journal generation and digest;
- monotonically increasing audit sequence;
- last committed transition receipt and its predecessor commitment;
- transition operation ID for exact retry recovery.

All ownership transitions and journal-generation advances must serialize through this same validator-scoped transaction boundary. A backend that only offers independent per-instance keys is insufficient. The backend must provide linearizable reads and durable serializable transactions for the validator key, with documented behavior under failover and restore.

The existing per-instance records cannot be treated as an ownership registry. Migration to this schema requires an explicit versioned protocol and must not infer or silently choose an owner from whichever instance starts first.

## 4. Enrollment and handoff

### First enrollment

1. An external operator ceremony approves the exact chain ID, validator public key, initial signer instance ID, and initial journal digest.
2. The service verifies the authenticated mTLS client identity and authorization for that validator.
3. A create-if-absent transaction creates the validator-scoped record at ownership epoch 1.
4. The receipt binds the complete identity, initial digest, epoch, audit sequence, and approval evidence reference.
5. A duplicate exact request returns the same receipt; a different owner or digest is rejected.

### Planned handoff

1. Stop new signing requests at the old signer and drain or resolve every in-flight request.
2. Reconcile the old signer's complete journal with the node safety journal and replay-verified chain.
3. Independently approve a handoff naming the exact old owner, new owner, current epoch, current journal digest, and new signer instance ID. Require dual control outside the signer process.
4. Atomically compare the expected old owner/epoch/digest and advance the ownership epoch while assigning the new owner.
5. Initialize the new signer from the exact witnessed journal state and verify its digest before enabling signing.
6. Verify the old signer is unable to sign after the handoff. If the custody layer cannot enforce that guarantee, the handoff is not safe for multi-host operation.

There is no automatic takeover after a timeout, missing heartbeat, or presumed host failure. Recovery from an unavailable old signer is a separate, dual-controlled incident procedure.

## 5. Fencing must reach the signing boundary

A witness-side epoch check alone is not sufficient if an old process can retain a software private key and sign while disconnected from the witness.

Production safety therefore requires one of these explicitly reviewed deployment models:

- **Single-host custody:** the signing key is available only to one fenced host/process, with exclusive storage and host-level recovery controls; or
- **Enforced remote custody:** the HSM/key service itself checks the current validator ownership epoch (or an equivalent non-replayable fencing token) for every signature operation and rejects stale epochs.

A token checked only by an application process that already holds exportable key material is not a complete fence. A paused old process must not be able to resume and sign after ownership has moved.

The selected model must be tested with a paused former owner, a concurrent new owner, partitions, delayed requests, duplicate requests, and restore/failover scenarios.

## 6. Required API changes

Before implementation, version the witness API and replace instance-scoped authority with validator-scoped operations. The exact API contract must define:

- validator-scoped read and create-if-absent enrollment;
- ownership transfer with expected owner, epoch, digest, and independently authorized approval;
- journal advance requiring current owner and ownership epoch;
- revocation and recovery operations with separate dual-control authorization;
- exact idempotency keys and receipt verification;
- authenticated client authorization scoped to the validator, operation, and current ownership epoch.

Do not accept a caller-supplied epoch as proof of ownership. The service must compare it against the authoritative record inside the same transaction that authorizes the state change. The TLS client fingerprint must come from the verified peer certificate, never a request header or body.

## 7. Fail-closed behavior

Reject and preserve evidence for:

- missing, malformed, stale, rolled-back, or conflicting ownership state;
- two different owners attempting to enroll the same validator;
- any journal advance from a non-current owner or stale epoch;
- handoff with an unexpected prior digest, epoch, or owner;
- unavailable or non-linearizable backend;
- ambiguous handoff outcome without exact read-back;
- incomplete reconciliation or an unverified new owner's journal;
- a former owner that cannot be proven unable to sign.

No lease timeout, process restart, local config edit, new instance ID, or empty journal may create a new owner implicitly.

## 8. Focused acceptance matrix

| Scenario | Required result |
| --- | --- |
| Two instances concurrently attempt first enrollment | Exactly one validator-scoped owner wins; the other is rejected. |
| Same instance retries exact enrollment after lost response | Same receipt; no epoch increment. |
| Different instance attempts enrollment after first enrollment | Rejected; cannot create a parallel record. |
| Current owner advances with current epoch and digest | One atomic generation advance. |
| Old owner advances after handoff | Rejected by witness and signing custody. |
| Old owner pauses before handoff and resumes after handoff | It cannot produce a signature; test the actual key boundary, not just the HTTP API. |
| Two handoffs race | One compare-and-set winner; the loser must read back and stop. |
| Backend unavailable, stale, restored, or split-brain | No signing authorization. |
| New owner has a different journal digest | Handoff remains disabled; operator recovery required. |
| Backup restore attempts to decrement ownership epoch | Rejected by independent trust root / backend recovery controls. |

Tests must use a deterministic transactional backend for protocol logic and a separately controlled integration environment to validate the actual custody fence. An in-memory backend cannot establish production durability or independence.

## 9. Rollout and compatibility

This design is not a drop-in extension to the current `createSignerWitnessService` API. It changes the authority key and record schema. Implement it only after selecting the backend and custody enforcement model, approving the API version, and specifying migration/recovery semantics.

Do not automatically migrate existing instance-scoped records. If any production state ever exists, operators must reconcile all candidate instance histories and explicitly authorize one validator-scoped ownership record. For the current pre-launch project, the implementation can be developed against disposable test identities, but production readiness still requires independent review.

## 10. Decision gates

Implementation is blocked until the project explicitly selects:

1. the concrete backend and evidence for linearizable, durable validator-scoped transactions;
2. the actual signing custody model and how stale epochs are enforced at the key boundary;
3. the independent dual-control approval and emergency recovery process;
4. the versioned API and record schema;
5. the test environment capable of exercising pauses, partitions, failover, restore, and real signing-custody rejection.

Until then, the existing witness service remains a protocol/business-logic prototype, not a single-writer guarantee.

## 11. Executable reference-model coverage

The isolated test file `tests/validator-scoped-signer-fencing.test.js` now expresses the validator-scoped state-machine contract using a deterministic in-memory serialized backend. It covers:

- two distinct signer instances racing to enroll the same validator (one owner only);
- exact enrollment retry without an epoch or audit-sequence increment;
- journal advance bound to current owner, ownership epoch, generation, and digest;
- planned handoff with a monotonically increasing ownership epoch;
- rejection of the former owner's stale-epoch journal advance;
- competing handoffs from one expected epoch (one winner);
- backend outage failing closed without implicit takeover.

**Evidence boundary:** these tests validate the reference state machine and its expected API semantics only. The backend is process-local and volatile; approval evidence is a test fixture; no production witness API, durable database, external trust root, mTLS authorization integration, or HSM/private-key fencing is implemented by this test. In particular, rejecting an old owner's witness request does not prove that an old process holding an exportable private key cannot sign offline.

The production decision gates in section 10 remain unchanged. Do not use this reference model as a production backend or claim that validator single-writer safety is implemented.

