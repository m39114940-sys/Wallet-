# External Signer Integration Assessment

Status: design assessment only. This document does not certify a production HSM, TPM, remote signer, or anti-equivocation service.

## Scope reviewed

The current validator signing path was reviewed in:

- `chain/crypto.js` — `signValidatorMessage`
- `chain/consensus.js` — proposal and vote signing, durable vote intent, and restart recovery
- `node/node.js` — validator initialization and `ConsensusSafetyStore` lifecycle
- `node/consensus-safety.js` — local durable vote/lock journal

## What the current boundary guarantees

1. A signer object must expose a 64-hex-character public key. A signing request is a string message.
2. An external signer is invoked through `signer.sign(message, { signal })`; the returned 64-byte Ed25519 signature is checked against the configured public key and the exact message before use.
3. The legacy encrypted-keyfile path remains supported through `privateKeyDer`; the code does not claim that this path is hardware-backed.
4. A validator's vote intent is persisted before the signing operation. A different target for the same height/round/step is rejected by the local journal.
5. If persistence fails, consensus stops before signing or gossip. Ambiguous proposal-signing failures do not permit assembling a different proposal in the same round. Vote retry reuses the previously persisted target.
6. Signer calls can be bounded by a timeout and receive an abort signal. A timeout does not prove the remote signer did not complete the operation; callers must treat the outcome as ambiguous.

## What it does not guarantee

The present interface is a generic message-signing adapter, not a proven protected signing boundary.

- It does not require the signer to maintain monotonic height/round state.
- It does not require the signer to persist an anti-equivocation reservation before using its private key.
- It does not attest that the signer is an HSM/TPM, identify a hardware trust anchor, or prove that anti-rollback state survived reset or replacement.
- It does not prevent a compromised host from asking a permissive external signer to sign conflicting messages.
- It does not detect a privileged rollback that restores both the chain database and the local consensus journal to an older, mutually consistent snapshot.
- The local journal's atomic writes, fsync, permissions, and process lock protect against important ordinary crash and concurrency failures, but are not a tamper-proof trust anchor against an attacker controlling the host or storage.

Signature verification proves that the configured key signed the exact message. It does not prove that the signer followed a safe signing policy.

## Required production contract before integration

Any production signer intended to close the rollback/double-signing gap must expose a documented, authenticated operation with all of the following properties:

1. **Canonical signing context:** chain ID, protocol/domain version, validator public-key fingerprint, height, round, step (proposal/prevote/precommit), and target hash are unambiguously bound to the signed bytes. The signer independently parses or verifies this context; it must not trust caller-supplied metadata that can disagree with the message.
2. **Atomic anti-equivocation reservation:** before private-key use, the protected boundary durably reserves the tuple `(chainId, validator, height, round, step)` for exactly one target hash. An identical retry may return/reproduce the same signature; a conflicting target must be rejected.
3. **Rollback-resistant freshness:** reservation state is anchored outside the host's rollback domain (for example, a suitable hardware monotonic mechanism, a remote witness quorum, or a reviewed combined design). A non-exportable key alone is insufficient.
4. **Fail-closed availability:** loss of the required protected state, witness quorum, attestation, monotonic freshness, or signer integrity must prevent signing. There must be no silent fallback to local keys or weaker algorithms.
5. **Recovery and lifecycle controls:** reset, replacement, migration, key rotation, backup restore, and disaster recovery require authenticated procedures that preserve or explicitly re-establish the anti-equivocation history.
6. **Auditability:** reservations, identical retries, rejected conflicts, state recovery, and administrative actions produce tamper-evident audit records without exposing private key material.

The signer API should return an authenticated result identifying the key, algorithm, canonical message digest, reserved tuple, and protected-state generation. The host must still verify the returned signature against the exact canonical message. These fields are evidence to validate, not substitutes for the signer's protected enforcement.

## Required adversarial acceptance tests

A candidate implementation must demonstrate, with an independently reviewed hardware or remote-witness setup:

- same tuple + same target retry succeeds idempotently;
- same tuple + different target is rejected, including concurrent requests;
- restoring an old host snapshot cannot erase a reservation;
- restoring old chain data and old local journal together still cannot cause a conflicting signature;
- signer timeout followed by late completion cannot lead to a second target being signed;
- witness partition, stale witness response, witness equivocation, hardware reset, counter rollback, and device replacement all fail closed;
- key rotation and disaster recovery preserve the anti-equivocation invariant;
- the signer cannot be induced to sign a message whose parsed tuple differs from the authenticated request context.

Tests must run against the real candidate boundary. A mock signer or software-only counter is useful for unit tests but cannot establish hardware-backed or remote anti-rollback guarantees.

## Decision

The current external signer abstraction is a useful key-isolation seam and verifies signatures correctly, but it is **not sufficient evidence of rollback-resistant anti-equivocation**. Production validator signing remains blocked until a concrete signer technology and threat model are selected, implemented, and independently tested. No HSM/TPM/witness implementation is selected by this document.
