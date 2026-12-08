# Witness crash-recovery and rollback matrix

Status: test/design evidence for the isolated durable-file prototype. Not a production protocol or deployment approval.

## Persistence sequence

The file prototype uses: temporary-file creation → complete write → temporary-file fsync → close → atomic rename → parent-directory fsync → successful return to caller.

A reservation must not be treated as acknowledged before the complete sequence returns successfully. If the operation fails, the live instance is poisoned and must not accept another reservation.

## Failure and recovery cases

| Failure point | Expected local state | Safe recovery behavior | What this does not prove |
|---|---|---|---|
| Before temporary file creation | Canonical file unchanged | Restart from canonical file | No protection against restoring an older canonical file |
| During partial temporary write | Canonical file unchanged; temporary artifact may remain after abrupt process death | Do not infer a reservation from the temporary artifact; inspect/quarantine operationally | No proof of host/disk integrity |
| After temporary-file fsync, before rename | Canonical file unchanged; complete temporary artifact may remain | Restart from canonical file; retry same request | No protection against coordinated rollback |
| Rename fails | Previous canonical file should remain; current process is poisoned | Restart and reconcile; retry exact request | No distributed serialization |
| After rename, before directory fsync | New canonical content may be visible, but durability outcome is ambiguous | Do not continue in the same process; restart and reconcile; exact retry must be idempotent | A power-loss/filesystem rollback may restore older content |
| Directory fsync succeeds, before caller receives response | Reservation is locally committed; caller may not know | Restart and retry exact request; return duplicate rather than allocate a second slot | No external freshness proof |
| Host/disk/VM/backup restored to an older internally valid snapshot | Old state appears structurally valid | Must compare against an independent monotonic authority or independent witness quorum before any signing | Local checksums, sequence numbers, atomic rename and fsync cannot detect this alone |

## Acceptance evidence added

- A post-rename directory-fsync failure poisons the live instance.
- After restart, an exact retry is expected to return the existing reservation as a duplicate, not allocate a new sequence.
- Restoring an older local snapshot is explicitly demonstrated to remain undetectable by this prototype. A conflicting reservation can be accepted after rollback; this is a negative security demonstration, not a passing security guarantee.

## Required boundary before production

A production design still needs independently operated freshness evidence, authenticated witness identities and messages, a formally selected fault model and quorum, membership/key lifecycle, partition and recovery rules, and a signer gate that fails closed when freshness cannot be established. Those choices remain unapproved and are intentionally not selected here.

No runtime consensus, signer, validator registry, keys, ledger, Genesis, Testnet/Mainnet, or economic parameters are changed by this work.
