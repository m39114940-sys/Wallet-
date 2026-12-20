# Durable P2P admission replay ledger v1

Status: single-writer local file-backed reference implementation and tests. Not integrated into P2P admission.

## Guarantees within its stated deployment model

- Append-only JSONL records with monotonically increasing sequence numbers.
- Hash-chain integrity across records; startup fails closed on malformed, altered, duplicate, or partial-tail records.
- Challenge nonce is consumed only after a full append and `fsync` succeeds.
- Reopening the store restores consumed nonces, preventing replay across ordinary process restarts.
- File mode is set to 0600; symlink following is disabled where the platform exposes O_NOFOLLOW.
- A configured capacity limit fails closed; old replay records are never silently pruned.

## Critical deployment boundary

This implementation is **single-writer only**. It does not provide inter-process locking, distributed consensus, replicated durability, or safe concurrent writes from multiple node processes. Run exactly one admission-ledger writer per file. For multi-process or multi-host deployments, replace it with a transactional durable backend using a unique constraint on challenge nonce and an atomic commit before the protected operation.

A power-loss / filesystem guarantee depends on the host filesystem and storage hardware honoring fsync. Directory metadata durability and backup/restore anti-rollback are not solved here. Restoring an older backup can resurrect consumed challenges; production must anchor the ledger high-water mark outside the restorable data volume or use an independent witness.

## Integration contract

1. Verify HMAC, scope, expiry and Hashcash work first.
2. Atomically consume the challenge nonce in this ledger.
3. Only after `consume()` returns may the caller execute the expensive protected operation.
4. On any ledger error, reject the request (fail closed).
5. Never prune entries merely because expiresAt is old unless an independently protected high-water checkpoint makes old challenges permanently invalid.
6. Keep the HMAC challenge key separate from validator, TLS and wallet keys.

No peer discovery, consensus, Genesis, Witness quorum, mining, wallet or Mainnet settings are changed.
