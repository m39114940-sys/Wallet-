# External signer witness service and backend contract

**Status:** provider-neutral service logic implemented; no production backend, deployment, independent trust root, or signer-journal integration is supplied.

Implementation: `node/signer-witness-service.js`. Focused tests use an in-memory, test-only backend in `tests/signer-witness-service.test.js`. The in-memory backend is not durable, not independent, and must never be configured for production.

## Service boundary

The service accepts an authenticated client fingerprint from the TLS transport and a JSON request. It authorizes the fingerprint against an explicit allowlist of immutable identity keys, then exposes:
- `read({ clientFingerprint, request })`
- `enroll({ clientFingerprint, request })`
- `advance({ clientFingerprint, request })`

The caller must obtain `clientFingerprint` from the verified TLS peer certificate. Never accept it from an HTTP header or request body. The service does not create an HTTPS listener and must be placed behind a TLS 1.3 mTLS transport that verifies client certificates and enforces request size/time limits.

The enrollment approval callback is mandatory. It must validate a real operator approval/dual-control ceremony and the intended Genesis validator identity. The current module only enforces that this callback returns `true`; it does not implement operator credentials or a ceremony.

## Required backend contract

A backend passed to `createSignerWitnessService({ backend, clients, authorizeEnrollment })` must implement:

- `read(key)`: linearizable read from the authoritative state; never serve stale replicas.
- `transact(key, callback)`: a per-key serializable/linearizable transaction. The callback receives the current record and returns `{ nextState, result }`. The backend must atomically and durably commit `nextState` before resolving with `result`. A rejected callback must not mutate state.
- Durable monotonic audit sequence and immutable receipt retention. The service stores the latest receipt in the record for exact retry; production audit retention must additionally be append-only and independently recoverable.
- Failover, restore, partition, and concurrent-writer semantics that preserve one winner for a given expected generation/digest.

A generic database, object-store conditional write, or process-local mutex is not automatically sufficient. A deployment must prove these semantics for its selected backend, including failover and restore behavior. The service deliberately provides no fallback or default backend.

## Safety properties and limits

- Identity is bound to the mTLS fingerprint allowlist and the complete tuple `(chainId, validatorPublicKey, signerInstanceId)`.
- First enrollment is create-if-absent and requires the external approval callback.
- An exact repeated enrollment returns the original receipt; conflicting enrollment is rejected.
- Advance is a one-generation compare-and-set. A retry of the exact most recent transition returns the same receipt.
- Revoked, unknown, unauthorized, malformed, or conflicting state fails closed.
- The receipt ID is a deterministic digest of its receipt fields; it is not a digital signature or independent attestation.

**Not yet implemented:** TLS listener for the witness endpoints, durable production backend, signed/fresh witness responses, immutable append-only audit service, operator enrollment/dual-control, revocation administration, signer journal write-order integration, node startup reconciliation, and production runbooks. Until these are delivered and independently reviewed, this service is a protocol/business-logic foundation only and does not establish anti-rollback protection or production signing safety.

## Validator-scoped single-writer gap

**Important:** the current identity key includes `signerInstanceId`. Two instances with different IDs therefore address different witness records. The per-identity CAS does not prevent both from enrolling and advancing independent records for the same `(chainId, validatorPublicKey)`. Existing in-memory tests do not establish cross-instance exclusion.

Do not describe this service as providing single-writer fencing. A validator-scoped authoritative record, monotonically increasing ownership epoch, dual-controlled handoff, and enforcement at the actual signing-key custody boundary are required. A witness-side epoch check alone cannot stop a paused former process that still holds an exportable software key from signing offline.

The design proposal and acceptance matrix are in [validator-scoped-signer-fencing-design.md](./validator-scoped-signer-fencing-design.md). This is a design-only proposal; no production backend or custody model has been selected, and no implementation is implied.


## Validator identity versus signer-instance ownership

The witness storage key is scoped to (chainId, validatorPublicKey), so two signer processes cannot create independent enrollment records for the same validator. The mTLS client authorization remains scoped to the exact (chainId, validatorPublicKey, signerInstanceId) tuple. The persisted record binds the active signer instance; requests from a different instance fail with WITNESS_OWNER_MISMATCH rather than being treated as a new validator.

This deliberately fails closed. It does not implement signer-instance handoff or lease transfer. A replacement instance requires a separately specified, independently authorized ownership-transfer/fencing protocol with a monotonic epoch and durable compare-and-set. Do not rotate signer instances or treat this service as production-ready until that protocol exists.
