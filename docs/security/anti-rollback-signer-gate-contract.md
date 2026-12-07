# Anti-Rollback Signer Gate Contract

**Status:** design contract only; not implemented or activated  
**Depends on:** hybrid signature envelope, validator key registry proposal, anti-rollback witness proposal, and architecture options  
**Security objective:** no private-key operation may sign a conflicting value for an already-used consensus slot.

## 1. Scope and non-goals

This document defines the minimum boundary between consensus code, a validator signer, and an anti-rollback witness quorum. It does not define a production wire protocol, select a BFT implementation, implement storage, or authorize integration with Testnet/Mainnet.

The signer gate is a safety boundary. It must not be implemented as a helper that callers can bypass, a boolean supplied by consensus, or an optional preflight check.

## 2. Trust boundary

- **Consensus caller:** untrusted for signer authorization. It may request a signature but cannot assert that a reservation exists.
- **Signer gate:** sole authorized path to private-key operations. It validates the request, local anti-equivocation state, witness evidence, and key authorization.
- **Key provider/HSM:** holds private keys and performs the requested operation only after the signer gate authorizes the exact bytes.
- **Witness quorum:** commits a single payload commitment to a slot and returns independently verifiable evidence.
- **Configuration authority:** supplies authenticated, current witness membership, quorum policy, key registry, protocol suite, and policy generation.
- **External freshness anchor:** detects rollback of the entire witness cluster and its local backups.

If consensus code, an RPC handler, a plugin, or another process can call the key provider without passing through this gate, the design is not safe.

## 3. Canonical request contract

A request must be validated and converted into canonical bytes before any witness or key operation. It must bind at least:

- chain identity and protocol/network domain;
- validator identity;
- key epoch and both hybrid public-key identifiers;
- height, round, and exact operation (proposal, prevote, or precommit);
- exact canonical consensus payload bytes and their digest;
- protocol version and cryptographic suite;
- authenticated witness-policy generation and configuration identifier;
- deterministic idempotency/request identifier.

The signer must derive the slot and digest itself from canonical bytes. It must not trust caller-supplied slot strings, payload digests, key fingerprints, or a caller-provided authorization flag.

Malformed, ambiguous, unsupported, non-canonical, over-sized, or context-mismatched requests are rejected before mutating state.

## 4. Required authorization sequence

The required order is:

1. Parse and validate the request and canonical payload.
2. Resolve validator identity and the active key pair from authenticated finalized registry state for the requested height.
3. Check the local durable journal. A conflicting payload, stale policy, unresolved prior operation, or corrupted journal blocks signing.
4. Obtain the current witness configuration and prove its freshness against the independent freshness mechanism.
5. Submit the exact slot and payload commitment to the witness protocol.
6. Verify the commit certificate locally: all signatures, member identities, membership/configuration proof, quorum threshold, log position, policy generation, chain identity, slot, digest, request ID, and freshness checkpoint.
7. Persist the reservation and verified certificate in the local anti-equivocation journal using the specified crash-durable transaction.
8. Only after steps 1–7 succeed, invoke both required private-key operations over the same exact canonical bytes.
9. Persist the complete signature result and operation outcome before returning it to the caller.
10. Return a result that binds the signatures to the exact request and reservation certificate.

No step may be skipped on a retry. A cache may optimize retrieval only if it is cryptographically bound to the current policy and freshness checkpoint and cannot bypass the durable checks.

## 5. Slot locking and retry rules

For one slot tuple (chain ID, validator ID, key epoch, height, round, operation):

- The first accepted reservation fixes exactly one canonical payload digest.
- The exact same request may be retried or reconciled.
- A different digest, key epoch, suite, request identity, or policy context is not an idempotent retry and must be rejected.
- Changing the request ID must never create a second reservation for an already-locked slot.
- A key rotation must not reset height/round anti-equivocation history.
- A new process or restored host must reconcile with current witnesses and freshness anchors before signing.

An exact retry may produce a fresh signature over the same canonical bytes if the signing algorithm permits this, but it must never authorize a different payload for that slot. If the system requires byte-identical retry results, that requirement must be implemented and proven by the key provider and durable result store; it must not be assumed.

## 6. State machine

Suggested signer states:

| State | Meaning | May invoke private key? |
|---|---|---|
| UNRESERVED | No reservation exists | No |
| VALIDATING | Request and context are being checked | No |
| RESERVING | Witness commit is pending | No |
| RESERVED | Fresh quorum certificate and local durable reservation agree | Only for the exact bound payload |
| SIGNED | Signature result is durably recorded | Exact-result retrieval only; no new payload |
| UNKNOWN_OUTCOME | A crash/timeout makes the signing outcome uncertain | No different payload; exact reconciliation only |
| CONFLICT | Witnesses or local state report incompatible payloads | No |
| QUARANTINED | Freshness, policy, key authorization, or storage state cannot be trusted | No |

State transitions must be monotonic within the same policy and key epoch. There is no automatic recovery from CONFLICT or QUARANTINED. Recovery requires authenticated reconciliation and an auditable procedure.

## 7. Error contract

The gate should expose typed, non-ambiguous failure classes, including:

- REQUEST_INVALID
- CONTEXT_MISMATCH
- KEY_NOT_AUTHORIZED
- KEY_EPOCH_STALE
- POLICY_STALE
- WITNESS_UNAVAILABLE
- WITNESS_QUORUM_INVALID
- WITNESS_FRESHNESS_UNPROVEN
- SLOT_CONFLICT
- LOCAL_JOURNAL_UNAVAILABLE
- LOCAL_JOURNAL_CORRUPT
- UNKNOWN_OUTCOME
- SIGNING_PROVIDER_UNAVAILABLE
- SIGNATURE_RESULT_NOT_DURABLE

Every failure before the key operation must guarantee that no private-key operation was invoked. Failures after invocation must be classified as potentially having signed; the gate must not falsely report that no signature exists.

Error messages must not leak private key material, seed values, secret provider paths, or sensitive witness credentials. Security-relevant conflict evidence must be retained in a protected audit channel.

## 8. Crash and failure boundaries

The implementation must be fault-injected at each boundary:

1. Before local journal read.
2. After local journal read, before witness request.
3. During witness reservation.
4. After witness commit, before response delivery.
5. After response delivery, before certificate verification.
6. After certificate verification, before local durable reservation.
7. During local journal commit/fsync.
8. After local reservation, before the first key operation.
9. Between the two hybrid key operations.
10. After both key operations, before signature result persistence.
11. After result persistence, before response delivery.

The critical invariant is that no failure can authorize a different payload for the same slot. If the process cannot prove the exact prior outcome, it must stop signing and reconcile. If the two hybrid operations are not both completed, the gate must not return a valid hybrid signature envelope.

## 9. Required tests

### Unit and contract tests
- Caller cannot bypass gate or supply a trusted boolean.
- Payload bytes, slot, chain ID, key epoch, suite, and request ID are cryptographically bound.
- Any single-field mutation invalidates the request or receipt.
- Exact retry succeeds without changing the reserved digest.
- Different payload for the same slot always fails.
- Missing, stale, malformed, replayed, mixed-policy, or insufficient-quorum receipts fail closed.
- Old key epoch, revoked key, and mismatched hybrid key pair fail closed.
- Local journal corruption or write failure prevents key invocation.
- Instrumented key provider proves zero key calls for every pre-authorization failure.
- Instrumented key provider proves both signatures cover the same canonical bytes.

### Integration and adversarial tests
- Two independent signer processes race for the same slot with different payloads.
- Restore a pre-reservation local backup while witnesses retain the reservation.
- Restore the entire witness cluster and its backups while external anchors retain a newer checkpoint.
- Partition, stale leader, stale replica, witness equivocation, quorum loss, and configuration transition.
- Crash at every boundary listed in section 8.
- Reboot and reconcile unknown outcomes without permitting a different payload.
- Attempt direct key-provider calls from every non-signer component and prove access is denied.

## 10. Acceptance criteria

The gate is not eligible for Testnet integration until all of the following are demonstrated:

- A complete call-graph and permission review proves the gate is the only path to private keys.
- The witness protocol, quorum assumptions, membership changes, and freshness mechanism have independent review.
- Durable storage and restore behavior meet a documented crash-consistency contract.
- All fault-injection tests pass on the actual implementation, not only an in-memory mock.
- The signer cannot invoke either private key before a fresh, valid quorum certificate and local durable reservation.
- No stale backup, process snapshot, policy rollback, or witness-cluster restore can erase a committed slot lock.
- A separate Testnet trial and recovery exercise are reviewed and explicitly approved.

Mainnet requires additional independent audits, prolonged adversarial Testnet evidence, operational readiness, and explicit governance approval.

## 11. Explicit non-claims

This contract is not production code, a formal proof, an implemented signer isolation boundary, a witness quorum, or an active protection. It does not certify SmartNode as unhackable or quantum-proof. It changes no consensus/runtime code, Genesis, Testnet/Mainnet configuration, validator membership, keys, or economic parameters.
