# Witness v2 monotonic checkpoint anchor contract

## Purpose

Defines a narrow authenticated adapter for the monotonic state required by Witness v2 key operations. It is intended to sit outside the validator process and outside the key provider's ordinary rollback domain.

The adapter verifies signed read/CAS receipts, binds them to a pinned anchor identity and key namespace, rejects malformed records, and detects rollback or same-sequence equivocation observed during one process lifetime.

## Required provider API

The independently operated anchor must expose:

- `read(identity)`: return a signed checkpoint receipt.
- `compareAndSwap(request)`: atomically compare the exact expected sequence AND digest, then advance to exactly the next sequence and supplied digest, or return a signed conflict receipt.

Every receipt is domain-separated and binds anchorId, chainId, keyId, namespace, sequence, and stateDigest. CAS receipts additionally bind previous sequence/digest, operationId, fenceEpoch, and APPLIED/CONFLICT status.

## Non-negotiable provider guarantees

The external anchor implementation must provide:

1. Linearizable compare-and-swap across all replicas and regions.
2. Durable monotonic state that cannot be rolled back by restoring a database backup or snapshot.
3. Independent administrative credentials and recovery controls from the validator operator and key provider.
4. Authenticated, signed receipts from a pinned anchor key, with key rotation and revocation procedures.
5. Atomic binding of sequence, digest, operation ID, and fence epoch; same operation replay must be idempotent and conflicting reuse rejected.
6. Independent audit evidence and tested disaster recovery that cannot lower the accepted sequence.
7. Availability/failure behavior that is fail-closed; no local-file fallback, no stale-replica fallback, and no quorum downgrade.

A plain PostgreSQL table, local file, replicated database without an anti-rollback root, or callback supplied by the caller does not meet this contract.

## Adapter limitations

This code is an interface/conformance adapter, not an anchor service. Its in-memory high-water mark only detects rollback within one running process. It cannot detect rollback after process restart unless the external anchor itself guarantees anti-rollback. It cannot prove that a provider's CAS is truly atomic or that its administrators are independent. A valid signature authenticates the receipt; it does not prove the truth of the provider's claims.

## Integration order

1. Deploy and independently audit an anchor implementation.
2. Pin its identity and receipt public key through an authenticated validator configuration transition.
3. Bind key-provider `signOnce` and `getOperationStatus` to the anchor's operation/fence checkpoint.
4. Make Witness INTENT quorum durable before key invocation.
5. Advance the anchor atomically at the key-use boundary.
6. Require RESULT quorum and durable terminal receipt before releasing signature bytes.
7. Fault-inject stale replicas, CAS races, provider crashes, anchor loss, backup restore, signer restart, key rotation, and network partitions.

No production signer integration, consensus behavior, quorum, Genesis, Testnet/Mainnet, stake, rewards, fees, or economic parameters are changed by this reference adapter.


## Required conformance tests before deployment

The adapter tests include an adversarial concurrent-CAS model in which two callers race from the same expected sequence and digest. The provider contract passes only if at most one transition is acknowledged as APPLIED and the competing request receives a correctly signed CONFLICT receipt reflecting the winning state. Tests also reject accessor-backed, hidden, and symbol-keyed receipt fields before any value getter can execute.

These tests validate the adapter's handling of provider responses and illustrate the atomicity contract. A local in-memory test double is not evidence that a deployed service is linearizable. The actual provider must pass the same contract suite against its real multi-replica deployment, including process restart, cross-region race, failover, restore, and administrative recovery tests, with independent audit evidence.


A `CONFLICT` receipt must echo the exact attempted `previousSequence` and `previousDigest`, and report a current sequence strictly greater than the attempted sequence. A conflict that claims the attempted checkpoint is still current, or that binds a different predecessor, is invalid. This prevents a correctly signed but unrelated/stale conflict response from being accepted as the result of this CAS request.


## Anchor object initialization hardening

The adapter resolves `read` and `compareAndSwap` through own/prototype data-property descriptors. Accessor-backed methods are rejected without executing their getters. This supports ordinary class-based provider implementations while avoiding arbitrary getter execution during adapter construction. It does not make a JavaScript Proxy trustworthy or establish the external provider's atomicity and durability.
