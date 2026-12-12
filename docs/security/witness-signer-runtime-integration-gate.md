# Witness signer runtime integration gate

Status: implementation blocker; this document does not authorize production signing.

## Verified current boundary

The independent quorum coordinator is a library with injected authority clients and durable checkpoint callbacks. It is not currently constructed by `node/signer-cli.js`, and `ValidatorSignerJournal.signOne()` does not call it. The CLI currently performs startup reconciliation and then exposes the remote signer service. Startup reconciliation is not a per-signature quorum authorization.

Therefore, a successful startup reconciliation or successful coordinator unit test MUST NOT be interpreted as per-signature Witness protection. Until this integration gate is closed, the signer must not be described or deployed as protected by the independent 3-of-4 operation quorum.

## Required signing sequence

For every proposal, prevote, and precommit, the final runtime path must enforce this sequence:

1. Validate the consensus envelope and anti-equivocation tuple.
2. Allocate and durably persist one stable 256-bit operation ID before any authority request.
3. Construct the canonical request digest binding chain ID, validator public key, signer instance ID, operation ID, operation type, height, round, message digest, and current fencing epoch.
4. Obtain and verify at least three independently signed, matching authority-local INTENT receipts. Any valid conflicting receipt is a halt condition.
5. Persist the signer-side intent-quorum checkpoint durably.
6. Persist a local key-invocation-started marker before invoking the private-key provider. If recovery sees this marker without a durable signature result, do not invoke the key again; require provider-specific idempotent recovery or operator reconciliation.
7. Invoke the private-key provider once and verify the returned Ed25519 signature against the configured validator public key and exact preimage.
8. Persist the exact signature locally. A local signed record is not yet a releasable result.
9. Submit the same operation ID and signature digest to each authority. Obtain at least three matching signed SIGNATURE_RESULT receipts.
10. Persist the signer-side result-quorum checkpoint durably.
11. Only then return/release the signature to the remote signer client or consensus node.

## Recovery invariants

- A retry never allocates a new operation ID for the same consensus tuple.
- A timeout, lost response, ambiguous database commit, or unavailable authority is not proof of rejection.
- If the key may have been invoked, no blind second key invocation is permitted.
- If intent quorum is committed but result quorum is unknown, retry only the exact same operation and signature digest; do not sign a replacement message.
- If a local signed record exists but result quorum is absent, it must not be returned to the caller until result quorum is re-established.
- A checkpoint callback is security-critical storage, not a convenience hook. It must provide authenticated, durable, rollback-resistant read-after-write semantics and must fail closed on uncertain commits.
- Authority endpoints must map one-to-one to separately operated runtimes, keys, databases, backup domains, and administrative credentials. Four URLs or four keys over one shared database do not establish independent fault domains.

## Required implementation and verification before production

- Add a mandatory quorum guard to the only signer entry point; remove/disable any alternate path that can invoke the key without it.
- Bind signer instance identity and a current monotonic fencing epoch to every operation. The epoch must come from an authoritative lease/fencing mechanism, not a hard-coded default.
- Persist separate states for pre-key intent, key invocation started/unknown, locally signed, and result quorum committed. Validate exact schemas and legal monotonic transitions on every load.
- Make the coordinator's durable checkpoint store tamper-evident and rollback-resistant; a mutable local JSON file alone is insufficient.
- Add integration tests that invoke the actual `ValidatorSignerJournal.signOne()` path with four independent authority stores, not just mocked coordinator clients.
- Inject crashes after every durable write and network boundary, including after provider success but before local signature persistence and after authority result commits but before signer checkpoint persistence.
- Verify no signature is returned when intent quorum, result quorum, or durable checkpoint persistence is unavailable.
- Verify startup recovery cannot replay a locally signed result before checking the exact remote result quorum.
- Verify all CLI, HTTP, RPC, test-helper, and administrative signing entry points pass through the same mandatory guard.
- Perform an independent security review and real multi-zone failure/failover testing before removing the Draft status.

## Explicit non-goals

This gate does not provision cloud resources, create production authority keys, change consensus rules, change Genesis, change token economics, or enable production signing. Those require separate approvals and real deployment evidence.

## Additional preflight requirement discovered during integration review

The current coordinator accepts an `expectedReceipt` projection from its caller. That projection includes predecessor/resulting generations and journal digests, but the coordinator's client contract currently has only `commitIntent` and `commitResult`; it has no authenticated per-authority preflight/read operation.

Before this coordinator can be wired to a live signer, the protocol must add a read/prepare stage:

- Query each authority's own durable state for the exact validator + signer instance + operation scope.
- Authenticate the response and bind it to that authority's pinned identity and authority-set version.
- Require the four authorities to agree on predecessor generation, predecessor journal digest, current fence epoch, and any unresolved operation status. Do not silently discard a stale or conflicting authority.
- Quarantine a lagging authority; do not let the coordinator choose an arbitrary majority predecessor if the protocol has not explicitly authorized safe reconciliation.
- Derive the expected INTENT receipt projection from this authenticated common predecessor, then request local durable intent commits.
- After the signature is known, derive the SIGNATURE_RESULT expectation from the same operation identity and exact signature digest.
- Treat a timeout during preflight as unknown state, not as permission to enroll, reset, or allocate a new operation ID.

Until that authenticated preflight API and its independent-store tests exist, passing a caller-constructed expected receipt is suitable only for protocol tests, not a production signer path.

## Quorum evidence persistence requirement

The signer checkpoint must retain the complete authority-signed receipt envelopes for both the intent quorum and result quorum, not merely a list of authority IDs. On every restart or retry, the signer must re-verify those persisted envelopes against the pinned authority set and exact operation/result binding before treating a previously committed phase as valid. A checkpoint with missing, altered, duplicate, revoked, or invalidly signed receipt evidence is not a recoverable quorum; it must fail closed and preserve the evidence for investigation. The coordinator now persists intent and result receipt envelopes in its checkpoint and re-verifies the intent evidence before result processing, and both receipt sets before accepting an already committed result phase. This remains library-level behavior; the durable checkpoint backend still needs tamper-evident, rollback-resistant implementation.

## In-memory request and receipt immutability

The coordinator snapshots the operation and expected receipt projection at method entry, before its first asynchronous boundary. It also clones and freezes each authority-signed receipt envelope before verification and checkpointing. This prevents caller mutation of an operation while network requests are in flight, and prevents a mutable response object from changing the evidence after it has been counted. This is an in-process integrity measure only; it does not replace authenticated transport, signed receipts, or rollback-resistant checkpoint persistence.
