# Validator anti-rollback trust-anchor design

**Status:** Architecture proposal for review; not implemented and not approved for production activation.  
**Security priority:** User funds and ledger safety take precedence over validator availability.

## 1. Problem statement

The local `ConsensusSafetyStore` journal detects ordinary process crashes, detected write failures, a stale chain paired with a newer journal, and several lock/commit conflicts. It cannot detect an attacker who can restore both the chain database and the journal to a mutually consistent older snapshot. A local file, filesystem permissions, atomic rename, `fsync`, or a process lock cannot establish freshness against an attacker with sufficient host or storage privileges.

This is a hard production blocker for validator signing until a trust anchor outside the rollback domain is selected, implemented, and independently reviewed.

## 2. Required security properties

Any accepted design must:

1. Bind state to the exact chain ID, validator public-key fingerprint, protocol version, and signing domain.
2. Prevent a validator key from signing two different targets for the same consensus height, round, and vote step.
3. Detect rollback of the local journal and chain snapshot together, not merely a mismatch between them.
4. Fail closed: if the trust anchor is unavailable, inconsistent, reset, migrated without authorization, or cannot prove freshness, signing remains disabled.
5. Preserve crash safety. A crash may cause a safe halt or skipped sequence number, never permission to issue a conflicting signature.
6. Support audited key rotation and recovery without resetting anti-equivocation history.
7. Avoid any emergency override that can silently erase prior signing commitments.

## 3. Candidate trust-anchor models

### A. Hardware monotonic state plus protected signing boundary

A hardware-backed component maintains non-rollbackable state associated with the validator identity and signing sequence. The signing boundary must enforce the policy; merely storing a counter in a TPM while leaving the private key freely usable by the host is insufficient.

Before a signature is released, the protected boundary must atomically reserve the signing tuple or advance a monotonic sequence and bind the reservation to the complete vote commitment. Gaps after crashes are acceptable. Reuse or decrement is not.

**Questions to resolve:** supported hardware and APIs; atomicity across reservation and signature; NV endurance; clear/reset behavior; owner-authorized recovery; remote attestation; backup and replacement procedures; multi-process concurrency; platform portability.

### B. Remote anti-equivocation witness

A remote service maintains durable reservations keyed by chain ID, validator identity, height, round, and vote step. It atomically accepts an initial target and permits only an identical retry for that tuple. Conflicting targets are rejected. A validator signs only after receiving a verifiable reservation receipt.

For high assurance, the witness must be replicated with a documented fault model, authenticated requests, durable quorum semantics, replay protection, audit records, and independently operated recovery. A single ordinary database endpoint is not a sufficient trust anchor.

**Availability rule:** if the witness quorum cannot provide a reservation, the validator does not sign. A timeout or cached local journal is not permission to bypass the witness.

### C. Combined hardware and remote witness

A protected local signing boundary enforces a monotonic local sequence while a remote witness provides independent anti-equivocation state. This can reduce dependence on one trust domain, but increases operational complexity and must have a precisely specified ordering and recovery protocol.

## 4. Why an HSM or quantum-resistant signature alone is insufficient

A non-exportable HSM key can reduce private-key theft, but it does not automatically remember consensus decisions or prevent a host from asking it to sign conflicting messages. The HSM must enforce an anti-equivocation policy or be coupled to a trusted monotonic state mechanism.

Likewise, ML-DSA or another post-quantum signature algorithm protects against a class of cryptanalytic threats; it does not prevent rollback, double-signing, compromised authorization, or malicious state restoration. Cryptographic algorithm strength and state freshness are separate security properties.

## 5. Signing protocol requirements

The implementation design must specify a single deterministic signing request structure containing at least:

- domain separator and protocol version;
- chain ID;
- validator public-key fingerprint;
- height, round, and vote step;
- target block hash or explicit nil value;
- canonical digest of the complete message to be signed.

The trust anchor must reserve the tuple before the private-key operation. A repeated request for the identical tuple and digest may return the original result or safely re-sign only if the signing scheme and protocol explicitly permit it. A different digest for an already reserved tuple must be rejected and audited.

Do not assume a counter increment followed by an unrelated host-side file write is atomic. Specify every crash point and prove that recovery cannot authorize a second target.

## 6. Recovery, migration, and replacement

- A missing, reset, replaced, or unverifiable trust anchor places the validator in QUARANTINED state.
- Restoring a disk backup must never reset the hardware or witness state.
- Hardware replacement requires authenticated transfer or re-establishment of the anti-equivocation history, with independent authorization and audit evidence.
- Key rotation must link old and new validator identities through the consensus-approved validator-set transition; it must not erase old reservations.
- No operator-only command may clear history and immediately resume signing.
- Recovery must be rehearsed on Testnet with power-loss, disk-rollback, witness-partition, hardware-reset, and key-rotation scenarios.

## 7. Required acceptance tests

Before production approval, tests must demonstrate:

1. Restore an old chain and old local journal together; the external trust anchor rejects signing.
2. Restore an old chain only; startup rejects the inconsistent checkpoint.
3. Restore an old journal only; startup rejects the stale sequence or reservation state.
4. Crash before reservation, after reservation, during signature generation, and after signature generation but before local persistence; no conflicting signature is possible.
5. Submit identical retries; behavior is deterministic and does not create a second conflicting reservation.
6. Submit a conflicting target for the same signing tuple; the trust anchor rejects it.
7. Partition the validator from the witness quorum; signing halts.
8. Reset or replace hardware; signing remains quarantined until an authenticated recovery process completes.
9. Run concurrent signing requests; serialization is enforced at the trust anchor, not merely by an in-process mutex.
10. Verify audit records and recovery authorization independently.

## 8. Decision gate

No candidate is selected by this document. Selection requires a threat model, hardware/platform inventory, failure analysis, cost and operational assessment, prototype, adversarial tests, independent security review, and explicit project approval.

Until then, the local journal remains defense-in-depth only. It must not be represented as protection against a privileged attacker who can roll back the host's complete storage state. Production validator signing remains blocked.
