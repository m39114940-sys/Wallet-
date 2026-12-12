# Validator key-provider fencing contract audit

Status: release-blocking signing-boundary finding (2026-12-12)

## Source paths inspected

- `node/signer-cli.js`
- `node/validator-signer-journal.js`
- `node/remote-validator-signer-service.js`
- `docs/security/validator-anti-rollback-witness-proposal.md`
- `docs/security/signer-first-enrollment-recovery-reference.md`

## Confirmed implementation

The CLI supports either an encrypted software keyfile or an external provider module. The provider module exports `createSignerProvider()`, returns a configured public key, and exposes `signMessage(preimage)`. A startup challenge verifies that the provider can produce a signature matching the configured validator public key. The journal then delegates private-key use through that callback.

The journal persists a local write-ahead intent and advances local high-water state before invoking `signMessage(message)`; it verifies the returned Ed25519 signature and persists the signed record afterward. The remote signing service calls this journal method.

These are useful local anti-equivocation and key-identity checks. They do not prove that the provider is hardware-backed, non-exportable, independently administered, or able to reject a stale owner at the instant of key use.

## Critical gap: provider API has no fencing input

The provider callback receives only the message preimage. It is not given a witness-authorized operation ID, monotonic ownership epoch, policy generation, or authenticated reservation proof. Consequently, the current interface cannot require the key-holding boundary to atomically check that the caller is still the active owner before each signature.

A startup challenge proves key correspondence at startup only. A process that remains alive after ownership transfer may still call a provider that does not independently enforce fencing. A local mutex, journal lock, process PID, or remote pre-check cannot close this gap across partitions and stale hosts.

## Required provider contract before production use

A production provider must expose an operation conceptually equivalent to:

- `describeIdentity()`: immutable algorithm and public-key identity, hardware/key handle identity, attestation metadata, and supported fencing capabilities.
- `signAuthorized(request)`: accepts a versioned canonical request containing chain ID, validator key ID, key epoch, signer ownership epoch, unique operation ID, consensus slot, operation type, and payload digest, plus independently verifiable authorization evidence.
- At the actual private-key boundary, atomically reject stale/revoked epochs and duplicate or conflicting consensus slots before invoking the private key.
- Persist anti-replay/high-water state in a rollback-resistant boundary shared by every path that can invoke the key.
- Return a signature plus an auditable provider result bound to the exact operation ID and accepted epoch; the caller must verify the signature against the configured public key.
- Fail closed on missing witness quorum, stale policy, unavailable anti-rollback state, ambiguous recovery, unsupported algorithm, or lost authorization.

The exact evidence format and quorum policy must be separately versioned and reviewed. Do not pass a caller-supplied boolean such as `witnessApproved: true`; the provider must verify cryptographic evidence itself or use a separately trusted authorization gateway whose fencing is enforced at the key boundary.

## Deployment requirements

- Prefer a non-exportable HSM/PKCS#11 or isolated signing gateway with independently protected ownership epoch.
- If a provider cannot guarantee per-operation fencing, classify it as development/test-only and do not use it for production validator keys.
- Software-key fallback must remain explicitly disabled for production deployment.
- Old hosts must be unable to invoke the key after handoff, even if they retain process memory, disk images, TLS credentials, or a copied configuration.
- Recovery and key rotation must preserve consensus anti-equivocation history; never reset high-water state merely because a new key or host is provisioned.

## Acceptance tests

1. Active epoch can sign; stale and revoked epochs are rejected at the provider boundary.
2. A stale host remains rejected after network partition and later reconnection.
3. Two hosts concurrently submit conflicting requests for one consensus slot; at most one authorized operation reaches the private key.
4. Exact retries with the same operation ID return only the exact prior result; changed payload under the same slot is rejected.
5. Crash before authorization, after authorization, during key invocation, and after signature generation but before response is recoverable without a second conflicting signature.
6. Provider reset, backup restore, HSM replacement, key rotation, and policy rotation cannot lower the enforced epoch.
7. Provider attestation/key identity mismatch, missing anti-rollback capability, or unavailable authorization service fails closed.

## Release decision

The current generic `signMessage(preimage)` provider interface is not a production fencing boundary. No production HSM/PKCS#11 provider or per-operation fencing implementation was found in the inspected PR source. Do not claim remote-signer production readiness, merge this PR as production-ready, or enable production validator signing until this contract is implemented and independently tested.
