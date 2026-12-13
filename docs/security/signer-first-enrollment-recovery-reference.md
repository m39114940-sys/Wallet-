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

## Implemented fail-closed default (issue #209, partial)

The signer CLI now enforces the "absent journal is not first enrollment" rule at startup:

- `ValidatorSignerJournal` accepts `onMissingJournal: "halt" | "create"`. The CLI always uses `"halt"`, so a missing `validator-signer-journal.json` stops startup with `SIGNER_JOURNAL_MISSING` before any key use or listener.
- First enrollment requires the explicit operator flag `--initialize-signer-journal`. It is refused if a journal already exists. The empty journal is written (fsynced) only after startup reconciliation succeeds and reports signer generation 0 with zero records; a failed reconciliation leaves no journal on disk.
- Before reconciliation, the signer attaches the anti-rollback witness (`--anti-rollback-witness-*`). For first enrollment the witness must already hold the operator-approved enrollment at generation 0 with the canonical empty-journal digest; an unreachable, unenrolled or mismatched witness halts before any journal is written. See section 12 of the anti-rollback witness contract.
- After enrollment, restarts run without the flag; a later deletion or loss halts again.

If an operator re-runs the flag after losing a journal, startup reconciliation still compares local generation/digest with the external Witness record: any enrolled history (generation > 0) mismatches and halts. Re-initialisation succeeds only when the Witness itself proves the validator never signed.

Still open for #209: the authenticated enrollment ceremony bound to an independently administered Witness, operator dual control, recovery for lost storage that preserves anti-equivocation history, and the ambiguous-enrollment / Witness-unavailable test matrix against a real backend. The `"create"` policy remains for tests and the explicit ceremony only.
