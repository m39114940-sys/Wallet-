# Production signer per-operation authorization and key-boundary gate

**Status:** security blocker and implementation contract. This document is not an implementation or proof of key fencing.

## Source trace

The current production path has two distinct gates:

1. `node/signer-cli.js` loads a startup-reconciliation provider and calls `reconcileSignerStartup()` before creating the HTTPS server.
2. After startup, `node/remote-validator-signer-service.js` validates the client certificate fingerprint and request, then calls `authorization.journal.sign(validated.message)` for each signing request.

The second path does not consult Witness. The journal persists a local intent and calls its configured `signMessage(preimage)` callback. The CLI currently accepts either a local software private key or an external provider exposing `signMessage(preimage)`. The provider startup challenge proves that the configured public key matches the signing callback; it does not prove non-exportable custody, current ownership, or fencing against a former process.

Consequently, a startup reconciliation receipt is a point-in-time admission decision. It is not a per-operation ownership lease and does not stop an already-running former signer from using an exportable key after a transfer or partition.

## Required safety contract

A production signing operation must be authorized and fenced at the component that actually controls the private key. A check performed only in the HTTP service or in the Witness client before calling an ordinary software signer is insufficient: ownership can change between the check and the signature operation, and an old process can bypass the HTTP service if it still holds the key.

The production key-custody interface must atomically:

- receive the exact chain ID, validator public key, signer instance/deployment identity, operation ID/request ID, canonical envelope and exact consensus preimage;
- establish the current monotonically increasing ownership/fencing epoch from an independently administered Witness trust domain;
- reject revoked, stale, expired, conflicting, unknown, or ambiguous authorization state;
- enforce the epoch at the key-use boundary, not merely return a boolean to the caller;
- bind the resulting signature to the exact operation ID and preimage;
- make exact retries idempotent and reject reuse of an operation ID with different content;
- fail closed when Witness quorum, freshness, or key-custody fencing cannot be established.

The API must define how authorization remains valid across the atomic key operation. A preflight callback followed by a separate unguarded `signMessage()` call is not sufficient.

## Transfer and recovery requirements

- Ownership transfer must increment a durable monotonic epoch and fence the old owner before the new owner is allowed to sign.
- A former process must remain unable to sign after network partition, restart, or restoration of an old local disk image.
- An ambiguous Witness response must be resolved by authenticated read-back of the exact operation ID and prior/desired state; do not guess whether a transfer or authorization committed.
- Key rotation, lost storage, Witness failover, and backup restoration need explicit operator ceremonies with dual control and audit evidence.
- If hardware-backed custody is unavailable, document the residual risk honestly; a software key retained by an old process cannot be cryptographically revoked by a remote database flag alone.

## Required adversarial tests

1. Old signer attempts to sign after a newer owner epoch is committed.
2. Old signer is partitioned from Witness while new owner takes over.
3. Authorization response is lost before signing and after signing.
4. Same operation ID is retried with identical and conflicting preimages.
5. Witness quorum unavailable, stale, forked, or rolled back.
6. Signer process crashes between durable journal intent, Witness authorization, key operation, and journal completion.
7. Old disk snapshot is restored after transfer or revocation.
8. Key provider restart and key rotation preserve the fencing floor.
9. Concurrent operations at one signer and across two signer instances race for the same ownership epoch.

## Release gate

Do not expose production signing until the real key provider implements the above atomic fence, the independent Witness backend and trust bootstrap are deployed and reviewed, all crash/partition tests pass on exact source, and an independent security review accepts the result.

The current startup reconciliation gate, local journal, mTLS transport, and in-memory/WAL Witness prototypes are useful controls but do not satisfy this contract. Keep PR #185 Draft and do not deploy this path to Testnet/Mainnet validators or real funds.


## Existing Witness enrollment API: scope and limitation

The repository already contains a provider-neutral Witness service and HTTPS routes for `read`, `enroll`, and `advance`. The enrollment service requires an authorization callback and a backend transaction; an exact retry for the same validator identity, signer instance, generation-zero state, and initial journal digest returns the original enrollment receipt. The anti-rollback client validates the response schema and receipt.

This is useful protocol groundwork, but it is not a production enrollment ceremony. The repository does not thereby supply an independently operated linearizable/durable backend, an independently provisioned approval authority, a production CLI enrollment-and-recovery workflow, or a fenced key provider. The approval string is only meaningful if the deployment's `authorizeEnrollment` implementation validates it against a separately administered authority. The service's enrollment idempotency is state-based; it is not a substitute for a complete cross-system operation log and crash-recovery protocol.

Do not describe the enrollment endpoint as proof that first enrollment, recovery, or ownership transfer is production-ready.
