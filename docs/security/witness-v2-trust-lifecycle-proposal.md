# Witness v2 trust lifecycle and recovery — proposal

Status: design-only companion to the Witness v2 contract and encoding profile.
This document records conservative lifecycle recommendations for independent review. It does not select production keys, authorize a threshold, or enable signing.

## 1. Bootstrap and initial enrollment

Initial enrollment is a high-risk trust ceremony, not an ordinary ownership-record update.

Recommended requirements:

- Provision the ownership-control trust set out of band through an independently authenticated administrative ceremony.
- Pin the trust-set version, public keys, key IDs, threshold, validator/signer scope, and allowed protocol domains in signer policy.
- Require proof of possession for every configured public key before activation.
- Record the ceremony transcript, approvers, key fingerprints, effective time, and resulting configuration digest in an append-only audit record.
- Reject an ownership record with a null predecessor unless the local signer is in an explicit 'UNENROLLED' state and the record is authorized by the pinned initial-enrollment policy.
- Permit initial enrollment exactly once per validator/signer tuple. Re-enrollment requires a separately authorized recovery/transfer procedure; it must not reset sequence numbers or epochs.

The actual threshold, key custody method, approver identities, and out-of-band channel remain deployment decisions. No default threshold is implied by this proposal.

## 2. Trust-set rotation

A trust-set transition must be an explicit signed object with:

- protocol/domain identifier and exact schema version;
- old and new trust-set versions;
- canonical digest of the complete new trust configuration;
- strictly increasing transition sequence;
- predecessor transition digest;
- effective control sequence and scope;
- old-set threshold authorization and new-set proof of possession.

The signer accepts a transition only when both the currently pinned old threshold and the proposed new threshold authorize the exact same transition digest. The transition is persisted atomically in rollback-resistant storage before the new set is used.

No implicit trust-on-first-use, key substitution by matching key ID, overlapping fallback, or automatic downgrade is permitted. A missing old threshold is a recovery event, not permission to trust a new set.

## 3. Key rotation and revocation

Ownership-control keys, Witness authority keys, and key-provider attestation keys are separate trust domains and must have separate rotation records and sequence checkpoints.

For normal rotation:

1. Publish a versioned transition under the currently trusted set.
2. Require authorization by the old threshold and proof of possession by the new key set.
3. Persist the transition and anti-rollback checkpoint.
4. Begin accepting new statements under the new version only after the effective transition is committed.
5. Preserve historical verification under the historical key version; never rewrite old signatures.

For suspected compromise:

- Immediately quarantine affected validator/signer tuples and stop new private-key operations.
- Revoke the compromised key for new authorization.
- Do not reinterpret old signatures as newly authorized or rewrite their timestamps.
- Require an independently authorized recovery transition and explicit reconciliation of in-flight operation IDs.
- If the compromise window or ownership of an operation cannot be established, retain quarantine rather than guessing.

A key-provider signing key rotation does not itself prove that the provider's underlying fence floor or idempotency store survived. Those stores require separate continuity evidence.

## 4. Provider sequence continuity

The key provider maintains a monotonic sequence scoped to its provider identity and key/fence domain. The signer persists the highest accepted sequence in rollback-resistant storage.

- A lower sequence is always rejected.
- An equal sequence is accepted only for an exact replay of the same attestation bytes and same bound operation context, if the protocol explicitly permits that replay.
- A higher sequence with a changed provider key requires a valid provider trust transition.
- A restored or cloned provider instance must not resume signing until its fence floor, operation-result ledger, and sequence high-water mark are reconciled against an authoritative source.
- Missing, reset, ambiguous, or unverifiable sequence state causes quarantine.

Sequence numbers must never be reset as a convenience during rotation, backup restore, migration, or operator handoff.

## 5. Authenticated equivocation and conflict policy

A validly signed statement that conflicts with another valid statement for the same validator/signer/operation tuple is evidence of equivocation, not a harmless outlier.

Recommended response:

- Reject the entire quorum, even if three other authorities agree.
- Persist both signed statements and their canonical digests as evidence.
- Quarantine the affected tuple and prevent intent/result progression or signature release.
- Preserve evidence for independent investigation; do not silently discard the fourth statement or automatically resolve by majority.
- Resume only after a separately authorized recovery decision, durable reconciliation across authorities, and proof that the key-provider fence remains current.

This policy applies only when both statements are authenticated, belong to the same exact operation tuple, and conflict on a safety-critical field. Unauthenticated garbage or unrelated operations must not be treated as equivocation.

## 6. Recovery state machine

The implementation should expose explicit states rather than infer safety from process availability:

- 'UNENROLLED': no production signing; initial enrollment only.
- 'ACTIVE': all trust roots, sequences, ownership records, provider fence, and operation journals are current.
- 'ROTATION_PENDING': old trust remains authoritative; new trust is not yet active.
- 'QUARANTINED': no new key operation or signature release.
- 'RECOVERY_PENDING': authorized recovery is in progress; signing remains disabled.
- 'RETIRED': tuple permanently disabled; historical evidence remains verifiable.

Only a verified, monotonic transition may leave 'UNENROLLED', 'ROTATION_PENDING', or 'RECOVERY_PENDING'. No timeout or successful process restart clears 'QUARANTINED'.

## 7. Required tests before implementation

- Initial enrollment accepted once and rejected on replay or on an already-enrolled tuple.
- Null predecessor rejected outside explicit enrollment.
- Old+new threshold required for normal trust-set rotation.
- Unknown, revoked, duplicate, or substituted key IDs rejected.
- Key-provider key rotation does not reset provider sequence or fence floor.
- Lower/equal-conflicting provider sequence rejected.
- Backup restore with missing or rolled-back checkpoints remains quarantined.
- Two valid conflicting authority statements for the same operation cause fail-closed quarantine despite a 3-of-4 majority.
- Unauthenticated conflicting data does not trigger authenticated-equivocation handling.
- Recovery preserves operation IDs and never causes a blind second signing invocation.
- Historical signatures remain verifiable under their historical trust-set versions.

## 8. Explicit non-goals

This proposal does not define the exact transfer-ack payload schema, choose production threshold values, identify real trust-root custodians, implement a verifier, modify v1, add database migrations, integrate signer entry points, or authorize production key use. Those items require separate schema approval, implementation, tests, and independent security review.
