# Durable P2P admission replay ledger v1

Status: local-filesystem exclusive-writer reference implementation and tests. Not integrated into P2P admission.

## Guarantees within its stated deployment model

- Append-only JSONL records with monotonically increasing sequence numbers.
- Hash-chain integrity across records; startup fails closed on malformed, altered, duplicate, or partial-tail records.
- Challenge nonce is consumed only after a full append and `fsync` succeeds.
- Reopening the store restores consumed nonces, preventing replay across ordinary process restarts.
- An atomic `.lock` file created with `O_CREAT | O_EXCL` prevents a second local OS process from opening the same ledger concurrently.
- The lock is released only by the process that still owns the same lock-file inode; constructor failures attempt safe cleanup.
- File mode is set to 0600; symlink following is disabled where the platform exposes O_NOFOLLOW.
- A configured capacity limit fails closed; old replay records are never silently pruned.

## Critical deployment boundary

This implementation permits **one writer process per local ledger file**. It uses an exclusive lock file to reject a second local process before it scans or appends to the ledger. It does not provide distributed consensus, replicated durability, or multi-host atomicity. Do not place the ledger on a network filesystem unless that filesystem's exclusive-create semantics have been independently verified. For multi-host deployments, replace it with a transactional replicated backend using a unique constraint on challenge nonce and an atomic commit before the protected operation.

A leftover lock is intentionally not reclaimed automatically based on PID or age: PIDs can be reused, and host restarts make stale-owner inference unsafe. If a process crashes and leaves `.lock`, an operator must first prove that no writer is active, then remove the lock file manually. The lock file contains diagnostic PID, hostname, creation time and a random token; those fields are not proof that an owner is dead.

A power-loss / filesystem guarantee depends on the host filesystem and storage hardware honoring fsync. Directory metadata durability and backup/restore anti-rollback are not solved here. The exclusive lock only addresses competing local processes; it does not prevent restoring an older valid ledger backup. Restoring an older backup can resurrect consumed challenges; production must anchor the ledger high-water mark outside the restorable data volume or use an independent witness.

## Integration contract

1. Verify HMAC, scope, expiry and Hashcash work first.
2. Atomically consume the challenge nonce in this ledger.
3. Only after `consume()` returns may the caller execute the expensive protected operation.
4. On any ledger error, reject the request (fail closed).
5. Never prune entries merely because expiresAt is old unless an independently protected high-water checkpoint makes old challenges permanently invalid.
6. Keep the HMAC challenge key separate from validator, TLS and wallet keys.

No peer discovery, consensus, Genesis, Witness quorum, mining, wallet or Mainnet settings are changed.
