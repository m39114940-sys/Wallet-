# Durable P2P admission replay ledger v1

Status: reference implementation requiring the node's shared exclusive storage lock. Integrated into every Hashcash-protected P2P route (see [hashcash-coverage-source-diversity-v1.md](./hashcash-coverage-source-diversity-v1.md)); not production-ready without an independent anti-rollback anchor.

## Guarantees within its stated deployment model

- Append-only JSONL records with monotonically increasing sequence numbers.
- Hash-chain integrity across records; startup fails closed on malformed, altered, duplicate, or partial-tail records.
- Challenge nonce is consumed only after a full append and `fsync` succeeds.
- Reopening the store restores consumed nonces, preventing replay across ordinary process restarts.
- The ledger requires the active `StorageLock` for the exact data directory before opening the file.
- The same shared node lock is revalidated before reading the size or consuming a nonce; if ownership is lost, the ledger is poisoned and rejects further consumes.
- `StorageLock` already provides cross-process exclusion, owner-inode checks, stale-lock fail-closed behavior and directory fsync; the ledger does not create a second competing lock mechanism.
- File mode is set to 0600; symlink following is disabled where the platform exposes O_NOFOLLOW.
- A configured capacity limit fails closed; old replay records are never silently pruned.

## Critical deployment boundary

This implementation requires the node's shared **StorageLock** for the exact data directory. That lock serializes local node processes before they open node storage; the replay ledger refuses to initialize without it and checks that it remains held before reporting its size or consuming a nonce. This is local node-process exclusion, not distributed consensus, replicated durability, or multi-host atomicity. The existing StorageLock tests cover competing Node.js processes, stale locks, symlink attacks, and lock-owner replacement.

A stale storage lock is intentionally not reclaimed automatically based on PID or age: PIDs can be reused, and host restarts make stale-owner inference unsafe. If a process crashes and leaves the node lock, an operator must first prove that no writer is active, then follow the documented storage-lock recovery procedure.

A power-loss / filesystem guarantee depends on the host filesystem and storage hardware honoring fsync. Directory metadata durability and backup/restore anti-rollback are not solved here. The shared node lock only addresses competing local processes; it does not prevent restoring an older valid ledger backup. Restoring an older backup can resurrect consumed challenges; production must anchor the ledger high-water mark outside the restorable data volume or use an independent witness.

## Integration contract

1. Verify HMAC, scope, expiry and Hashcash work first.
2. Pass the actual `DurableAdmissionReplayLedger` instance to the admission gate; the gate rejects duck-typed in-memory stores.
3. Atomically consume the challenge nonce in this ledger.
4. Only after `consume()` returns may the caller execute the expensive protected operation.
5. On any ledger or storage-lock error, reject the request (fail closed).
6. Never prune entries merely because expiresAt is old unless an independently protected high-water checkpoint makes old challenges permanently invalid.
7. Keep the HMAC challenge key separate from validator, TLS and wallet keys.

No peer discovery, consensus, Genesis, Witness quorum, mining, wallet or Mainnet settings are changed.
