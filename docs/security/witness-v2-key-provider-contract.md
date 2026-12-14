# Witness v2 operation-bound key-provider contract

## Scope

This module is a strict adapter and conformance boundary for a remote/HSM key provider. It is not a key store, distributed lock, durable journal, anti-rollback anchor, or production HSM implementation.

The adapter accepts only providers exposing both:

- `signOnce(operation)`
- `getOperationStatus(operation)`

A legacy `signMessage(preimage)` callback is insufficient and is never used as a fallback.

## Required operation binding

Every request binds:

- chain ID, validator public key, signer instance ID;
- stable 256-bit operation ID;
- monotonically increasing fence epoch;
- provisioned key ID;
- exact message and SHA-256 message digest.

The adapter rejects identity mismatch, malformed values, message/digest mismatch, stale/invalid fence syntax, extra fields, accessors, and malformed provider responses before releasing a signature.

## Provider obligations that this adapter cannot prove

The provider implementation itself must guarantee, atomically at the key boundary:

1. The first accepted operation ID is bound to one exact tuple: chain, validator, signer instance, key ID, fence epoch, and message digest.
2. Repeating the exact tuple returns the same durable signature result; the same operation ID with any changed field is rejected.
3. A fence epoch lower than the highest accepted epoch for that key is rejected, including after process restart, failover, and backup restore.
4. Concurrent duplicate requests cannot cause multiple distinct signing outcomes.
5. The signature and operation result survive crashes and are queryable by the exact same operation tuple.
6. A timeout is an unknown outcome. The caller must query the same operation ID and must not create a replacement operation.
7. The provider's status query is authoritative and authenticated; a local cache is not sufficient.

If the HSM/KMS cannot enforce these properties natively or through a separately administered linearizable durable service inseparably coupled to key use, this contract is not satisfied.

## Result handling

- `SIGNED`: the adapter verifies the signature against the pinned validator public key and exact message before returning it.
- `PENDING` / `NOT_FOUND`: no signature is released.
- Any unknown status, mismatched binding, malformed response, or invalid signature: fail closed.
- Provider errors and timeouts propagate. There is no legacy fallback or automatic new operation ID.

## Security boundary

The included tests exercise adapter validation and adversarial response handling. They do not prove HSM atomicity, rollback resistance, operator independence, or production readiness. Production integration remains blocked until a real provider passes independent conformance, crash/race/rollback fault injection, and security review.


The adapter configuration pins `keyId` alongside chain ID, validator public key, and signer instance ID. Every operation must use that exact provisioned key identifier; the caller cannot switch key IDs between operations through this adapter instance.


Provider status parsing reads the own data-property descriptor for `status` before accessing its value. Accessor-backed status fields are rejected without executing their getter, matching the adapter's exact-schema treatment of all other response fields.


## Provider object hardening

Adapter construction reads the pinned `publicKey` only from an own data-property descriptor; it does not invoke an accessor. The `signOnce` and `getOperationStatus` methods are resolved through own/prototype data descriptors, allowing ordinary class-based SDK clients while rejecting accessor-backed methods without executing their getters. This protects adapter initialization from accidental or hostile getter side effects. It does not make a JavaScript Proxy or an untrusted provider implementation a trusted hardware boundary.
