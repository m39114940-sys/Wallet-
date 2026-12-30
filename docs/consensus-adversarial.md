# Consensus Adversarial Hardening (B103)

## Scope
- Conflicting commitments (equivocation) at the same height are rejected.
- Tampered hashes are rejected.
- Duplicate votes from the same validator are detected.
- No-quorum commitments are rejected.
- Finality persists across restart and rejects conflicting re-commitment.
- Authority roster rejects shared/missing/outside identities.
- SIGKILL during durable write leaves valid state.
- ENOSPC/EACCES propagates without corrupting state.