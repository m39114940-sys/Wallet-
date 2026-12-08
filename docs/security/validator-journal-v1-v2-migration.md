# Validator safety journal V1 to V2: migration decision and operator runbook

**Status: design proposal only — not an executable migration procedure.**  
**Applies to:** validator-local `consensus-safety.json` journals.  
**Current behavior:** V1 journals are rejected with `CONSENSUS_SAFETY_MIGRATION_REQUIRED`. Preserve that fail-closed behavior.

## 1. Safety decision

A V1 journal does not record durable proposal intents. Its contents therefore cannot prove that the validator did not sign a proposal whose response or local record was lost. A synchronized chain, a matching block tip, or an apparently empty mempool does not prove absence of such a signature.

Consequently:

- Do not convert V1 JSON to V2, initialize a replacement V2 journal under the same validator key, delete/reset/rename the V1 journal to bypass startup checks, or edit journal fields by hand.
- Do not infer that a validator never signed from missing local records.
- Keep the validator stopped and preserve its original V1 journal read-only.
- A safe return to service requires a chain-governed transition to a **new validator signing identity**, with an activation point and authorization rules established by an approved protocol/governance change. The old identity must not resume signing.
- This document does not define or authorize that protocol transition. Until it exists and is independently reviewed, the validator remains offline.

This is intentionally a fail-closed compatibility break, not a data-conversion task.

## 2. Immediate containment checklist (V1 validator)

1. Stop the validator process and prevent service-manager restart loops.
2. Isolate its consensus signing capability. Do not copy decrypted private keys to another host or process.
3. Preserve the original journal, configuration, binary/build identifier, logs, and relevant signer/key-custody audit records. Preserve timestamps and filesystem metadata where practical.
4. Create an access-controlled, read-only forensic copy; calculate and record a cryptographic digest of the original and copy. Do not modify the original.
5. Record chain ID, validator public key, last observed committed height/hash, software version, host identity, shutdown reason, and operator/time of containment.
6. Check for duplicate validator processes or signer instances using the same identity. Do not start a second instance to investigate.
7. Escalate missing, corrupt, inconsistent, or unexpectedly absent records as a security incident. Do not repair by deleting evidence.

## 3. Evidence required before any future re-enrollment

A future governance-approved process must establish all of the following before a replacement identity can sign:

- The old validator identity is disabled/revoked under an authoritative, chain-governed rule, with an auditable activation height/epoch. No local-only configuration switch is sufficient.
- A new key is generated and provisioned through an approved ceremony, with dual control and proof of possession. The new private key is never derived from or copied from the old key.
- The validator-set transition, activation boundary, quorum implications, and treatment of the old identity are specified and independently reviewed.
- The V1 journal and all available signer records remain preserved and are included in the audit package. An absent record is not evidence that no signature was emitted.
- The replacement node has a replay-verified chain and a newly initialized V2 safety journal bound to the new identity and correct chain ID. Initialization must be through a future approved tool/procedure, not manual JSON editing.
- If a production remote signer is used, its durable records are reconciled against the node journal and replay-verified chain using the three-way reconciliation contract in `validator-signing-interface.md`. An unavailable, stale, incomplete, or ambiguous signer view blocks startup.
- A multi-machine restart/fault-injection exercise and independent protocol/security review pass before production use.

Any mismatch between chain history, preserved V1 evidence, new V2 state, or signer records blocks activation and requires investigation. No automatic conflict resolution is permitted.

## 4. V2 journal retention and storage-exhaustion policy

The current V2 implementation compacts vote and proposal intents to the highest durable round for the active height. The high-water round is derived from the durable lock, retained votes, and retained proposal intent. At most the current-round vote intents and highest-round proposal intent are retained; the lock remains separate with its block and polka proof so a validator can safely recover a locked value. Legacy V2 journals with multiple rounds are not rewritten at load: they compact on the next successful higher-round durable write. This count compaction does **not** establish a byte-size bound: retained proposal blocks, lock blocks, polka proofs, and certificates can still be large.

Until a separately reviewed retention/compaction protocol exists:

- Never prune, truncate, rotate away, or rewrite anti-equivocation records merely to reclaim disk space.
- Never delete a journal, lock file, temporary evidence, or signer record as an automatic recovery action.
- Monitor free space, journal size, write/fsync/rename failures, and proximity to the per-height intent cap.
- On write failure, cap exhaustion, uncertain durability, or storage exhaustion, stop signing and raise an operator alert. Do not continue with an in-memory-only journal.
- Restore only from a verified, access-controlled backup whose freshness and anti-equivocation completeness can be established. If completeness cannot be established, keep the validator offline.
- Do not use a shared/network filesystem for the local prototype unless its locking, atomic rename, and durability semantics have been independently validated.

A future retention design must specify a chain-anchored checkpoint format, proof that discarded records cannot be needed to prevent equivocation, backup/restore semantics, crash consistency, and independent review. No such compaction protocol is approved by this document.

## 5. Operator recovery decision table

| Condition | Required action |
| --- | --- |
| V1 journal detected | Stop validator; preserve V1; no same-key V2 initialization. |
| V1 journal missing for an existing validator identity | Treat as missing safety evidence; stop and investigate. |
| V2 journal corrupt, identity-mismatched, or chain-inconsistent | Fail closed; preserve evidence; no reset or hand repair. |
| V2 journal write/fsync/rename failure or storage exhaustion | Stop signing; preserve journal and diagnostics; no pruning. |
| Signer unavailable or reconciliation view incomplete | No signing; do not treat absence as an empty history. |
| Signer has a record absent from node journal, or targets differ | Security incident; stop validator and preserve both sources. |
| Approved new identity transition not yet active | New identity must not sign early; old identity remains disabled as specified by governance. |
| All future re-enrollment gates independently approved | Follow only the separately published, versioned migration/re-enrollment procedure. This document alone is not authorization. |

## 6. Required implementation gates (not implemented here)

Before this design can become an executable runbook, the project needs:

1. A chain-governed validator identity rotation/re-enrollment protocol with explicit activation semantics.
2. A reviewed operator tool that verifies evidence and initializes the replacement V2 journal without modifying the archived V1 source.
3. Remote signer durable reconciliation and key lifecycle controls, if remote signing is selected.
4. A tested backup/restore and disaster-recovery procedure.
5. Multi-process/multi-machine fault injection covering crashes, lost responses, stale reads, disk-full, fsync/rename failures, and identity transitions.
6. Independent protocol and security review, followed by explicit production approval.

## 7. Non-goals and network safety

This design note does not implement migration, alter consensus rules or thresholds, activate VRF or StateRoot V2, change Genesis or validator membership, or modify Testnet/Mainnet configuration or economic parameters. It does not authorize PR #125 to merge or any validator to resume signing.
