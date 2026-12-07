# New Validator Enrollment Reference Model

**Status:** test-only in-memory reference model  
**Related contract:** `docs/security/new-validator-enrollment-key-epoch-contract.md`  
**Safety boundary:** no production keys, no consensus integration, no persistent registry, no external witness

## Purpose

Exercise the enrollment and key-epoch state machine before any runtime implementation is considered. The model is deliberately isolated and accepts explicit test evidence objects. It does not perform real cryptographic proof verification, membership authorization, durable commits, signer-gate checks, or witness authentication.

## Model behavior

- A new identity enters `PENDING_MEMBERSHIP` only after all configured test proof records match the exact algorithm, key fingerprint, and challenge digest.
- Activation requires separate membership authorization, a durable-commit assertion, signer-gate readiness, valid membership-transition assertion, and matching freshness metadata.
- Active identities begin at epoch 1.
- Rotation accepts only the exact next epoch and requires proofs for every proposed key, a transition authorization assertion, durable-commit assertion, and matching freshness metadata.
- Replaced fingerprints are retained in a retired-key set and remain globally reserved: another validator identity cannot enroll or rotate onto a fingerprint that is active or retired elsewhere. Snapshot restore also rejects cross-identity reuse of retired fingerprints.
- Rotation is blocked while a signing outcome is unresolved.
- Signing authorization requires active status, the exact current epoch, and matching freshness metadata.
- Quarantined identities cannot sign or rotate.
- Test snapshot/restore exercises serialization shape only; it is not disk durability or rollback protection.

## Explicit limitations

The booleans and references supplied to this model stand in for independently verified evidence. A caller can fabricate them. Therefore passing these tests does not demonstrate cryptographic security, authority separation, storage atomicity, witness quorum safety, crash consistency, or production anti-rollback.

The model accepts an explicit test-fixture list of legacy validator IDs and rejects those IDs from new enrollment. This fixture is not an authenticated production legacy registry and does not establish the real legacy/new activation boundary. A future separately reviewed mechanism must anchor that classification independently of restorable validator state.

## Adversarial test coverage

The accompanying test file covers duplicate identity/key enrollment, malformed and mismatched proofs, missing activation gates, membership authorization separation, epoch rollback/skip, same-identity and cross-identity retired-key reuse, unresolved signing outcomes, stale freshness, quarantine, and malformed test snapshots.

## Execution

Run the repository's normal test suite in CI. No production or consensus test is replaced by this reference model.
