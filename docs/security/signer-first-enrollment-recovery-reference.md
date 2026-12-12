# Signer first-enrollment and ambiguous-recovery reference model

**Status:** test-only executable decision model. It is not connected to the signer CLI, node startup, witness client, or private-key provider.

## What this closes

The witness identity is validator-scoped: `(chainId, validatorPublicKey)`. A signer instance identifier is an ownership/fencing attribute, not part of the validator identity; the separate fencing contract binds the active owner and monotonic ownership epoch. The witness contract also specifies that an absent local journal is not proof of first enrollment, and that a lost compare-and-set response must be resolved by an authenticated read-back. This file turns the startup/recovery decision matrix into executable reference cases:

- A truly unenrolled identity plus verified operator approval enters a first-enrollment-only path.
- That path explicitly keeps signing disabled while the canonical empty-journal digest is enrolled with the witness first, the authenticated receipt is verified, the local empty journal is then created and fsynced, and chain/node-safety reconciliation remains outstanding.
- An absent local journal for an already enrolled identity halts; it cannot silently enroll again.
- A local journal without a matching witness enrollment halts.
- A local journal and witness must match exact generation and digest.
- Revoked, stale, unavailable, malformed, incomplete, or wrong-identity state halts.
- A lost witness response is resolved only if authenticated read-back matches either the exact desired state (committed) or the exact prior state (retry only the same operation). Any third state or unavailable read-back halts.

## Safety boundary

This model does **not** implement durable writes, an authenticated witness transport, an independent trust root, a production backend, atomicity between journal and witness, a startup gate, HSM/PKCS#11 enforcement, or operator dual control. The fixtures are in-memory values. The model is not evidence that the current signer is protected against journal deletion, rollback, split-brain, or offline signing by a process that retains an exportable key.

Do not connect this model to production signing as a substitute for those missing controls. The existing production integration blockers remain open, and PR #185 must remain Draft.

## Required production work

1. Select and independently administer a durable witness trust domain with proven linearizable reads and durable compare-and-set semantics across failover and restore.
2. Define first-enrollment authorization and key-to-Genesis proof-of-possession ceremony.
3. Integrate durable journal writes and witness transitions with explicit recovery for every crash boundary.
4. Enforce validator-scoped ownership epochs at the actual key-custody/signing boundary; a witness-side check alone cannot stop a former process holding an exportable key.
5. Integrate startup reconciliation with replay-verified chain state and the node consensus-safety journal.
6. Exercise multi-host crash, timeout, partition, backup/restore, and operator recovery, then obtain independent security review.

## Verification

The accompanying test file covers the decision matrix only. CI success validates the reference model's behavior; it does not establish production safety or authorize Testnet/Mainnet activation.

## Current startup-gate behavior

The production reconciliation function now rejects a journal instance whose
`journalWasMissingAtStartup` signal is true, before reading chain, node, or
Witness responses. This is intentionally a fail-closed recovery gate, not a
first-enrollment implementation. The current CLI has no production first-
enrollment ceremony, so an operator must not delete the journal and expect
startup to recreate it. Recovery requires the separately administered Witness
procedure described above; until that procedure is implemented and reviewed,
a missing journal remains a hard stop.

The signal is derived from an `lstat` result where only `ENOENT` is classified
as absent. Permission errors, I/O errors, symlinks, inode replacement, malformed
content, and size violations remain errors rather than first-use indications.
