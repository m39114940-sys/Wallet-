# External signer witness service and backend contract

**Status:** provider-neutral service logic implemented; no production backend, deployment, independent trust root, or signer-journal integration is supplied.

Implementation: `node/signer-witness-service.js`. Focused tests use an in-memory, test-only backend in `tests/signer-witness-service.test.js`. The in-memory backend is not durable, not independent, and must never be configured for production.

## Service boundary

The service accepts an authenticated client fingerprint from the TLS transport and a JSON request. It authorizes the fingerprint against an explicit allowlist of immutable identity keys, then exposes:
- `read({ clientFingerprint, request })`
- `enroll({ clientFingerprint, request })`
- `advance({ clientFingerprint, request })`
- `updateDigest({ clientFingerprint, request })` — digest-only CAS for the intent → signed transition (issue #206)

The caller must obtain `clientFingerprint` from the verified TLS peer certificate. Never accept it from an HTTP header or request body. The service is hosted by `node/signer-witness-https.js`, a separate TLS 1.3 mTLS adapter that derives the client fingerprint from the verified socket and enforces strict JSON parsing plus request/response size and time limits. The service itself remains transport-neutral.

The enrollment approval callback is mandatory. It must validate a real operator approval/dual-control ceremony and the intended Genesis validator identity. The current module only enforces that this callback returns `true`; it does not implement operator credentials or a ceremony.

## Required backend contract

A backend passed to `createSignerWitnessService({ backend, clients, authorizeEnrollment })` must implement:

- `read(key)`: linearizable read from the authoritative state; never serve stale replicas.
- `transact(key, callback)`: a per-key serializable/linearizable transaction. The callback receives the current record and returns `{ nextState, result }`. The backend must atomically and durably commit `nextState` before resolving with `result`. A rejected callback must not mutate state.
- Durable monotonic audit sequence and immutable receipt retention. The service stores the latest receipt in the record for exact retry; production audit retention must additionally be append-only and independently recoverable.
- Failover, restore, partition, and concurrent-writer semantics that preserve one winner for a given expected generation/digest.

A generic database, object-store conditional write, or process-local mutex is not automatically sufficient. A deployment must prove these semantics for its selected backend, including failover and restore behavior. The service deliberately provides no fallback or default backend.

## Safety properties and limits

- Durable witness storage is keyed by `(chainId, validatorPublicKey)`; mTLS client authorization is separately bound to `(chainId, validatorPublicKey, signerInstanceId)`. The persisted record binds the current owner instance.
- First enrollment is create-if-absent and requires the external approval callback.
- An exact repeated enrollment returns the original receipt; conflicting enrollment is rejected.
- Advance is a one-generation compare-and-set. A retry of the exact most recent transition returns the same receipt.
- `updateDigest` changes only the digest, never the generation, and is allowed exactly once after each advance; the next advance is refused until it happens. Audit sequence is 1 at enrollment, 2g after advance to g, 2g + 1 after the digest update, and the service rejects stored state at any other position.
- Revoked, unknown, unauthorized, malformed, or conflicting state fails closed.
- The receipt ID is a deterministic digest of its receipt fields; it is not a digital signature or independent attestation.

**Not yet implemented:** durable production backend, signed/fresh witness responses, immutable append-only audit service, real operator enrollment/dual-control, revocation administration, signer journal write-order integration, node startup reconciliation, and production runbooks. Until these are delivered and independently reviewed, this service is a protocol/business-logic foundation only and does not establish anti-rollback protection or production signing safety.

## Decentralized hybrid deployment direction

The selected low-cost direction and its boundaries are specified in [decentralized-hybrid-witness-architecture.md](./decentralized-hybrid-witness-architecture.md), with a candidate protocol comparison in [witness-consensus-protocol-evaluation.md](./witness-consensus-protocol-evaluation.md). It proposes one shared 4-operator witness group with a 3-of-4 quorum target, while keeping consensus and transaction validation peer-to-peer. This is a design target only: no distributed quorum protocol, production backend, quorum certificate, or independent operator deployment is implemented by this service. The initial low-cost custody model deliberately prohibits automatic multi-host signer takeover unless the actual key boundary can enforce fencing.

## Remaining validator-scoped single-writer gap

The current validator-scoped storage key prevents two signer instances from creating independent enrollment records for the same `(chainId, validatorPublicKey)`. Requests from a non-owner instance fail closed with `WITNESS_OWNER_MISMATCH`. This is an exclusion check, not a complete ownership-transfer or fencing protocol.

A safe handoff still requires independently authorized ownership transfer, a monotonically increasing ownership epoch enforced by durable linearizable CAS, and enforcement at the actual signing-key custody boundary. A witness-side epoch check alone cannot stop a paused former process that still holds an exportable software key from signing offline.

The design proposal and acceptance matrix are in [validator-scoped-signer-fencing-design.md](./validator-scoped-signer-fencing-design.md). No production backend or custody model has been selected.


## Validator identity versus signer-instance ownership

The witness storage key is scoped to (chainId, validatorPublicKey), so two signer processes cannot create independent enrollment records for the same validator. The mTLS client authorization remains scoped to the exact (chainId, validatorPublicKey, signerInstanceId) tuple. The persisted record binds the active signer instance; requests from a different instance fail with WITNESS_OWNER_MISMATCH rather than being treated as a new validator.

This deliberately fails closed. It does not implement signer-instance handoff or lease transfer. A replacement instance requires a separately specified, independently authorized ownership-transfer/fencing protocol with a monotonic epoch and durable compare-and-set. Do not rotate signer instances or treat this service as production-ready until that protocol exists.
