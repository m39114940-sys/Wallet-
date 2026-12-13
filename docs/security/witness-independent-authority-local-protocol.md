# Independent Witness authority-local operation protocol

Date: 2026-12-12  
Status: **protocol proposal for review; not implemented or approved**  
Related: PR #218; `witness-independent-quorum-profile.md`; `witness-quorum-deployment-topology-review.md`; `witness-per-signature-ledger-contract.md`.

## 1. Purpose and boundary

This document defines the missing authority-local state machine needed to make four independently operated Witness authorities compatible with a signer-side 3-of-4 quorum.

It deliberately does not reuse the current PostgreSQL adapter's shared-database quorum transaction as an authority implementation. Each authority owns one independent ledger and one authority signing key. Each authority signs only statements about its own durable state. The signer aggregates the signed statements.

This is a protocol proposal, not production-ready code. It does not authorize signing, alter consensus, or approve a deployment.

## 2. Deployment invariant

For authorities W1-W4:

- Each authority has a distinct operator, cloud/root account, deployment credentials, database administrator, runtime identity, signing key, backup policy, and audit destination.
- An authority's signing key is unavailable to its database and is not stored in the database.
- No shared writable database, common application signing process, common cloud administrator, or shared secret may control multiple authority votes.
- Each authority endpoint returns only that authority's signed receipt.
- The signer owns the quorum coordinator and verifies receipts against a pinned, versioned authority set.
- A fourth endpoint backed by the same authority state or administrative control plane is not an additional vote.

## 3. Request identity

Every operation request contains the exact fields below. All four authorities receive byte-equivalent canonical request content.

- protocol version;
- authority-set version expected by the signer;
- chain ID;
- validator public key;
- signer instance ID;
- operation ID: 32 cryptographically random bytes encoded as 64 lowercase hex characters;
- operation type: `INTENT` or `SIGNATURE_RESULT`;
- consensus operation: proposal, prevote, or precommit;
- consensus height and round;
- request digest;
- message digest;
- current fencing epoch;
- expected previous authority generation and journal digest.

The operation ID is created once and durably persisted by the signer before any network request. A retry must reuse the exact ID and exact request. Reuse with any different field is a permanent conflict.

The request digest must be computed over a fully specified canonical encoding with a domain separator. The current receipt serializer is a constrained JSON subset; it is not yet independently certified as a complete RFC 8785 implementation. Cross-language test vectors and independent review are required before production use.

### 3.1 Canonical request digest (implementation binding)

The PostgreSQL adapter recomputes `requestDigest`; it does not trust a caller-supplied 64-hex value. Version 1 hashes UTF-8 bytes of the compact JSON array below with SHA-256:

```json
["SNN-WITNESS-OPERATION-v1","chainId","validatorPublicKey","signerInstanceId","operationId","operationType",12,0,"messageDigest",3]
```

The array positions are, in order: domain/version, chain ID, validator public key, signer instance ID, stable 256-bit operation ID, consensus operation type, consensus height, consensus round, SHA-256 digest of the exact signing preimage, and current fence epoch. All strings are exact UTF-8 strings; height, round, and fence are non-negative safe integers (height and fence positive). The digest is lowercase hexadecimal SHA-256 of the serialized array. Any change to one field changes the digest and must be rejected before database mutation. The operation ID remains constant across every retry.

This compact array encoding is intentionally narrower than general JSON canonicalization: it has fixed field order, fixed primitive types, and no attacker-controlled object key ordering. Independent implementations must use published byte-for-byte test vectors before interoperating. This request digest is distinct from authority receipt payload canonicalization.

Reference vector: chain `snn-testnet`, validator `a` repeated 64 times, signer `signer-01`, operation ID `b` repeated 64 times, operation `prevote`, height `12`, round `0`, message digest `e` repeated 64 times, fence `3` produces `43e3d024ef9c4f93c092db0fd586f47af4bd779eb94d3c4f5181805776d6a15f`.
## 4. Authority-local durable state machine

Each authority maintains its own per-validator ordered journal and operation table. A minimal operation lifecycle is:

`ABSENT -> RESERVED -> INTENT_COMMITTED -> RESULT_COMMITTED`

A terminal rejection may occur only before `INTENT_COMMITTED`:

`RESERVED -> REJECTED`

No transition may leave `INTENT_COMMITTED`, `RESULT_COMMITTED`, or `REJECTED`. A committed intent whose key-provider outcome is unknown remains unresolved; it must never be silently converted to rejection or a new operation.

### 4.1 RESERVE

On a new request, the authority:

1. authenticates the signer identity and verifies the pinned authority-set version is acceptable;
2. validates the complete operation identity, consensus tuple, digest, and fence;
3. checks the authority's own current validator generation and journal digest;
4. rejects a conflicting operation for the same consensus tuple;
5. atomically writes the operation as `RESERVED`, including an append-only audit event;
6. durably commits the transaction before acknowledging.

An exact retry returns the existing state. Same ID with a different digest or identity is rejected. A different ID for the same consensus tuple is rejected.

A `RESERVED` record is sticky. It must not expire automatically or be deleted after a timeout: an old delayed request could otherwise become valid after the reservation was forgotten. Recovery requires the same operation ID or an explicit audited administrative quarantine/recovery procedure that does not erase the old tombstone.

### 4.2 COMMIT_INTENT

After verifying that the reservation still matches the current local fence and predecessor state, the authority atomically:

1. appends the intent transition to its own durable journal;
2. advances its own generation exactly once;
3. records the resulting journal digest and audit checkpoint;
4. marks the operation `INTENT_COMMITTED`;
5. commits durably;
6. only after successful durable commit, creates and returns its own Ed25519-signed receipt.

The receipt states only: this authority durably committed this exact intent transition. It does not claim that a 3-of-4 quorum exists.

The authority must never sign before durable commit. If the database commit acknowledgement is lost, the authority resolves the same operation ID from its authoritative primary and either returns the already committed receipt or reports an unknown outcome. It must not create a second operation or issue a receipt for an uncommitted state.

### 4.3 COMMIT_RESULT

After the signer has obtained and verified at least three matching committed intent receipts and has invoked its key provider under the local recovery rules, it submits the exact signature bytes (or a cryptographically bound signature digest plus the required independently verifiable evidence) to the same authorities using the same operation ID.

Each authority verifies:

- the operation is already `INTENT_COMMITTED`;
- the request, validator, chain, consensus tuple, signer instance, and fence match;
- the signature is valid for the pinned validator public key and exact message;
- the result is not in conflict with any previously recorded result.

It then durably appends the result, advances its generation once, marks `RESULT_COMMITTED`, commits, and signs its own result receipt. The result transition must be exactly sequential from the committed intent: its `previousGeneration` equals the intent receipt's `resultingGeneration`, its `previousJournalDigest` equals the intent receipt's `resultingJournalDigest`, and its own `resultingGeneration` is exactly one greater. A result receipt that repeats the intent generation or skips a generation is invalid even if its signature is valid. A retry returns the same durable result receipt. The result receipt must bind `resultDigest` to SHA-256 of the exact signature bytes stored by that authority; a receipt that only says “committed” without this binding is insufficient.

An authority must never return a result receipt for a different signature, message, or operation ID.


## 4.4 Deterministic shared transition digest (v1)

Every authority must derive the same logical journal digest for the same accepted transition. The transition digest is therefore computed from a fixed-position JSON array, not from database row order, local timestamps, authority IDs, generated UUIDs, or authority-specific audit checkpoint values.

The implementation is `node/witness-authority-transition.js`; its public function is `computeWitnessAuthorityTransitionDigest(input)`. The exact input keys are:

- `chainId`, `validatorPublicKey`, `signerInstanceId`, `operationId`, `requestDigest`;
- `consensusOperationType`, `consensusHeight`, `consensusRound`, `fenceEpoch`;
- `phase` (`INTENT_COMMITTED` or `RESULT_COMMITTED`);
- `previousGeneration`, `previousJournalDigest`, and `resultDigest`.

The hash preimage is UTF-8 of this compact JSON array, in exactly this order:

```json
["SNN-WITNESS-AUTHORITY-TRANSITION-v1","chainId","validatorPublicKey","signerInstanceId","operationId","requestDigest","prevote",12,0,3,"INTENT_COMMITTED",7,"previousJournalDigest",null]
```

The resulting generation is exactly `previousGeneration + 1`. The resulting journal digest is lowercase SHA-256 of the preimage. For `INTENT_COMMITTED`, `resultDigest` must be null. For `RESULT_COMMITTED`, it must be the lowercase SHA-256 digest of the exact validator signature bytes. The result transition's predecessor must be the intent transition's resulting generation and resulting digest.

Authority-specific values (`authorityId`, authority key ID, local database transaction ID, local audit checkpoint, timestamps, and statement sequence) are deliberately excluded. They are evidence about the local authority's durable commit and must be signed/validated separately; they must not cause honest authorities to derive different shared journal digests. Conversely, the shared transition digest must never be substituted for proof that any particular authority durably committed its own state.

Published intent vector: chain `snn-testnet`, validator key `a` repeated 64 times, signer `signer-01`, operation ID `b` repeated 64 times, request digest `c` repeated 64 times, `prevote`, height 12, round 0, fence 3, predecessor generation 7, predecessor digest `e` repeated 64 times, null result digest. Expected resulting generation: `8`; expected digest: `6e01b60f43c4c82e19fb331f9fac49c881bd3639192983bb6100b300bcb5f854`.

The separate derived-expectation test uses message digest `d` repeated 64 times and recomputes the operation request digest from the full operation tuple. Its request digest is `a5b53de170d5f7f1563043938de21f00f2ca177d3204fa774d79322e515dc15e`; with the same predecessor fields, the resulting transition digest is `2866f1caf3ce5935cd0475b727d02b57c4d1d57cbe950d6fc6d198bd71657703`. This is a second vector and does not replace the explicit `c`-repeated transition primitive vector above.

This is a deterministic encoding contract and reference implementation, not yet an independently reviewed cross-language standard. Before production use, a second implementation must reproduce the vector byte-for-byte, and four-store tests must prove each authority persists the same digest while retaining independent local audit evidence.


## 4.5 Deriving receipt expectations from authenticated preflight

The signer must not invent or accept caller-supplied predecessor generations and journal digests. `node/witness-authority-transition-expectation.js` derives the expected intent receipt projection only from a verified 3-of-4 preflight result. It requires the same operation identity in every signed state statement, an ACTIVE signer, the current fence, and a common `RESERVED` phase. It derives the next generation and deterministic journal digest with the v1 transition function.

The result expectation is derived from the persisted intent expectation and the SHA-256 digest of the exact 64-byte Ed25519 signature. It advances exactly one generation from the intent result. A different operation, signature, predecessor, or malformed preflight is rejected.

This module is a deterministic expectation builder and tests only; it is not yet wired into `createIndependentWitnessQuorumCoordinator` or `ValidatorSignerJournal.signOne()`. Until that wiring and durable checkpoint verification are implemented, callers can still provide `expectedReceipt` directly to the coordinator, so this helper alone does not close the caller-controlled expectation gap.

## 5. Quorum formation is signer-side

The authorities do not wait for a quorum bundle to commit their own local transitions. That would create a circular dependency: an authority would need receipts from the quorum before it could commit the state that its own receipt describes.

Instead:

- Each authority independently commits its local transition and signs its own receipt.
- The signer verifies all responses against the exact expected operation.
- The signer counts distinct, non-revoked authority IDs only.
- Three matching receipts form the signer authorization quorum.
- Fewer than three matching receipts means fail closed.
- A fourth response that conflicts with the three matching responses is a security alarm and must be recorded. The signer may not silently discard conflicting evidence and proceed until the conflict policy is independently reviewed. The initial conservative policy is to halt on any valid signed conflict.

A quorum certificate is a signer-side verification result, not a fourth database transaction and not a claim signed by a shared Witness server.

## 6. Generation and predecessor alignment

The authorities must agree on the predecessor state for an operation. Every request therefore binds the expected previous generation and journal digest.

An authority that is behind, ahead, fenced, restored from stale backup, or otherwise unable to prove the exact predecessor must refuse to sign that transition. It must not independently "catch up" by accepting a later generation without a verified recovery procedure.

If one authority misses an operation, it may not count toward the next operation's quorum until it has reconciled its full ordered history against independently signed checkpoints and can prove it has not forgotten an acknowledged operation. A simple generation number copied from another authority is insufficient.

This makes the safety/availability trade-off explicit: a divergence may reduce the active quorum below three and halt signing until the lagging authority is safely repaired or formally replaced through authority-set rotation.

## 7. Partial progress and recovery

| Observed state | Required signer behavior |
|---|---|
| 0-2 authorities committed intent | Do not invoke key. Retry/resolve same operation ID only. |
| 3 matching intent receipts | Intent quorum may authorize the next guarded step, subject to durable local signer recovery state. |
| Unknown result from one or more authorities | Do not infer failure. Resolve same operation ID; halt if 3 matching committed receipts cannot be proven. |
| 3 matching result receipts | Result quorum may authorize returning the verified signature. |
| Fewer than 3 result receipts | Do not return signature as completed. Keep operation unresolved and resolve same ID. |
| Valid signed conflicting receipt | Halt signing and raise a security incident. |
| Authority unavailable after durable commit | Exact retry/status must return its existing receipt once authoritative state is recovered. |
| Stale backup or uncertain authority history | Quarantine authority; it contributes no vote. |

A timeout is never proof that an operation did not commit. A `NOT_FOUND` response is useful only when read from the authority's authoritative, fenced primary after it has waited out any in-flight operation for that validator. Even then, it permits only an exact retry using the same operation ID.

## 8. Critical local signer recovery requirement

The local signer journal must distinguish at least:

- operation prepared and ID persisted;
- intent quorum verified;
- key invocation durably marked as started;
- key invocation outcome known or unknown;
- signature locally verified and durably stored;
- result quorum verified;
- signature released to caller.

The current `ValidatorSignerJournal.signOne()` implementation stores a local `intent` before calling `signMessage()`. On a later attempt, if that record is still in `intent` state, the current code throws `SIGNER_KEY_INVOCATION_OUTCOME_UNKNOWN`; it does **not** automatically call `signMessage()` again. This is the correct fail-closed behavior for an ambiguous crash, but it is not yet a complete v2 recovery protocol.

Important remaining limitations:

- The journal generates and persists a local random operation ID in its intent record, but the current `signMessage(message)` callback receives only the message. The operation ID is not passed to the key provider, so provider-side idempotency by operation ID is not established.
- The local journal's `intent` / `signed` states are not yet atomically bound to the v2 coordinator's `INTENT_QUORUM_COMMITTED`, `KEY_INVOCATION_STARTED/UNKNOWN`, and `RESULT_QUORUM_COMMITTED` checkpoints.
- The current `signOne()` path still uses the legacy optional single-witness `advance` / `updateDigest` interface. It does not invoke the four-authority preflight or 3-of-4 intent/result coordinator.

Required behavior for the future integrated path: persist the stable operation ID and exact request digest before network calls; obtain a fresh verified 3-of-4 preflight; persist and verify the 3-of-4 intent certificate before any key invocation; pass the same operation ID to an idempotent key provider where supported; durably record invocation-started and unknown outcomes; obtain and persist a 3-of-4 result certificate before releasing the signature. If the provider cannot safely deduplicate and the invocation outcome is unknown, halt for explicit operator recovery. Never generate a replacement Witness operation ID for the same logical request.

This recovery state must be persisted and validated atomically with the local signer journal and the independently rollback-protected v2 checkpoint. A process-local boolean or in-memory promise is not adequate.

## 9. Receipt requirements

An authority receipt must bind:

- protocol/domain and canonical encoding version;
- authority-set version, authority ID, and authority key ID;
- chain, validator, signer instance;
- operation ID and exact request digest;
- operation and consensus tuple;
- previous and resulting generation/journal digest;
- fence epoch;
- authority-specific cryptographic audit-chain checkpoint (`sha256:<64 lowercase hex>`), signed by its authority and checked against that authority's signer-side high-water checkpoint;
- exact phase and terminal status;
- `resultDigest`: null for enrollment/intent; for result receipts, SHA-256 over the exact 64-byte Ed25519 validator signature. The signer derives this digest from the signature bytes and must not accept a caller-supplied substitute.

The receipt signature is created only after the authority-local database commit has succeeded. The authority signing key must be independently controlled from its database administrator. The audit checkpoint is a deterministic SHA-256 hash-chain head over canonical authority-local events. Because each authority has a separate audit history and sequence, checkpoints are authority-specific and naturally differ. The signer must pin and advance a separate rollback-resistant high-water checkpoint for each authority; a rollback or equivocation by one authority is rejected independently. Checkpoint equality across authorities is not required and must not be used as a quorum field. **Implementation status:** the local PostgreSQL adapter now emits and verifies its authority-local hash-chain head, but the signer-side per-authority monotonic high-water store is still a release blocker; the current coordinator does not yet enforce cross-operation checkpoint freshness.

## 10. Required independent test topology

The protocol test harness must instantiate four independent authority stores and four independent Ed25519 keys. It must not use a single shared database with four keys as a substitute.

Required cases:

1. each authority commits its own reservation before issuing any receipt;
2. each authority commits intent locally without waiting for other receipts;
3. three matching intent receipts authorize the signer gate;
4. two intent receipts never authorize key use;
5. a valid conflicting fourth receipt halts signing;
6. a delayed duplicate reservation returns the same operation state;
7. same ID with changed digest is rejected by each authority;
8. different ID for same consensus tuple is rejected by each authority;
9. one authority's DB rollback quarantines that authority;
10. one authority's key compromise cannot forge three distinct receipts;
11. partition after one/two/three local commits is recovered using same operation ID;
12. crash after authority DB commit but before receipt response returns the same receipt on exact retry;
13. signer crash after intent quorum but before key invocation resumes only from durable state;
14. signer crash after key invocation begins never causes an unsafe blind second invocation;
15. result quorum is required before signature return;
16. authority rotation/revocation does not retroactively authorize stale receipts;
17. all authorities enforce the same predecessor generation/digest and fencing epoch;
18. status reads from stale replicas never authorize signing or replacement operation IDs.

Each signer negative-path test must assert both private-key provider invocation count and signature-return count.

## 11. Implementation gates

1. Independent protocol review and state-machine model checking.
2. Implement one authority-local storage adapter and receipt issuer; prove it has no dependency on external quorum receipts.
3. Implement a signer-side coordinator that gathers four independent authority responses and verifies a 3-of-4 quorum.
4. Extend local signer journal with stable operation IDs and explicit key-invocation recovery states.
5. Make the guard mandatory in every production signing entry point.
6. Add four-store integration and crash/partition/failover tests.
7. Deploy separate operators/accounts/keys only after operational and independent security review.

Until these gates pass, keep PR #218 Draft, Issue #206 open, and production validator signing disabled.

## 2026-12-12 implementation increment: signer-side quorum collector

Added `node/witness-independent-quorum-coordinator.js` with focused tests in `tests/witness-independent-quorum-coordinator.test.js`.

Implemented in this increment:

- Requires exactly four pinned authority identities and exactly four distinct authority client entries.
- Submits the same operation to each authority-local `commitIntent` or `commitResult` method.
- Verifies each returned endpoint identity matches the authority identity assigned to that client.
- Accepts three matching signed receipts when one authority is unavailable.
- Fails closed with fewer than three receipts.
- Passes every returned receipt (including a fourth response) into the existing pinned-key quorum verifier. A valid but conflicting fourth receipt therefore halts the operation rather than being silently ignored.
- Derives the signature result digest from the exact 64-byte signature and rejects caller-supplied digest mismatch before network calls.
- Requires a caller-supplied durable checkpoint callback and records SUBMITTING before contacting authorities and QUORUM_COMMITTED only after successful verification.

Tests cover 4/4 success, 3/4 availability, 2/4 refusal, a signed conflicting fourth receipt, endpoint/authority identity substitution, result digest mismatch, and result quorum availability.

### Explicit limits of this increment

This is a signer-side coordinator library and contract seam, not a deployed independent authority system:

- The four `commitIntent`/`commitResult` clients are injected; this repository increment does not yet provide four independent authority-local database implementations or HTTPS endpoints for those methods.
- The durable checkpoint callback is injected. Its storage must be rollback-resistant and independently reviewed; the module cannot prove that a caller's callback is durable.
- The coordinator is not yet mandatory in `ValidatorSignerJournal.signOne()`, the CLI, or consensus startup.
- It does not yet resolve partial authority commits through a status endpoint after restart; exact retry must use the same operation ID and authority-local idempotency.
- No production authority keys or separate operator/cloud/database accounts are provisioned.

Therefore, this increment does not authorize production signing and does not close the release blocker. Keep PR #218 Draft.

Coordinator hardening follow-up:

- The coordinator now recomputes the canonical operation request digest from chain, validator, signer instance, stable operation ID, consensus type/height/round, message digest, and fence epoch before any network call.
- The verifier is no longer injectable: the module always uses the repository's pinned Ed25519 receipt-quorum verifier.
- The authority set and client function objects are snapshotted/frozen at construction so later mutation of caller-owned configuration cannot silently replace pinned trust roots or endpoint methods.
- A durable checkpoint read callback is mandatory in addition to the write callback. Result collection requires a persisted matching INTENT quorum for the same operation ID, request digest, and authority-set version. Result retries are limited to the same signature digest once RESULT_SUBMITTING has been persisted.
- The coordinator preserves monotonic checkpoint phases across retries and does not downgrade a result-pending or result-committed record back to intent-pending.

The checkpoint callbacks remain an integration boundary. They must be implemented by a rollback-resistant signer store, and the coordinator must become a mandatory gate in the real signing path before these protections can be relied on in production.
