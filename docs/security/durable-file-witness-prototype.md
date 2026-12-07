# Durable file witness prototype

Status: isolated experimental prototype only. Not production anti-rollback protection.

The prototype writes one local JSON snapshot using this sequence:
1. Create a unique temporary file with restrictive creation mode.
2. Write all bytes and fsync the temporary file.
3. Atomically rename the temporary file over the canonical file.
4. fsync the containing directory on platforms where supported.
5. Acknowledge a reservation only after persistence returns successfully.

A failed persistence operation poisons the in-memory instance. It must be restarted and reconciled from disk before further use. A conflicting request is persisted as evidence before the conflict is returned.

## Deliberate limits

- Single-process reference adapter; no inter-process lock or distributed serialization.
- Local atomic replacement does not protect against restoring an older disk, VM, or backup snapshot.
- No independent monotonic freshness anchor, authenticated checkpoint, receipt signature, quorum, witness identity, signer gate, or consensus integration.
- Filesystem semantics are not proven identical across operating systems, filesystems, storage controllers, or power-loss conditions.
- This prototype must not be wired into production signing.

## Required next verification

- Run focused tests and full CI on the branch.
- Add fault injection at write, file fsync, close, rename, and directory fsync boundaries.
- After ambiguous commit outcomes, verify the instance remains unusable until restart and reconciliation.
- Exercise abrupt process termination and restart on supported filesystems.
- Review permissions, directory ownership, symlink/race behavior, disk-full handling, and platform-specific durability.
- Design a separate external freshness authority and quorum before claiming rollback resistance.

No production runtime, consensus, signer, keys, validator registry, Genesis, Testnet/Mainnet, or economics are modified.
