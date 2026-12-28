# Owner-key consensus authorization (B61)

This document describes `node/owner-key-consensus.js`.

## Rules

- A single owner key cannot sign a block, checkpoint, or consensus change.
- A threshold of independent owner keys is required (default 2-of-3 or higher).
- Each operation type has a distinct signature domain:
  - `SNN-OWNER-CONSENSUS-V1:BLOCK`
  - `SNN-OWNER-CONSENSUS-V1:CHECKPOINT`
  - `SNN-OWNER-CONSENSUS-V1:CONSENSUS_CHANGE`
- Replay is rejected across height, chain ID, hash, and signature.
- Keys have validity windows, revocation, and rotation that preserves old verification chains.

## Surfaces

- `OwnerKeyRegistry` stores owner keys and their lifecycle state.
- `OwnerReplayGuard` rejects duplicate and stale-height signatures.
- `verifyOwnerThreshold` verifies a quorum and fails closed on shortfall.
- `ownerConsensusMessage` builds the canonical signed message.

## Tests

- `tests/security/owner-key-consensus.test.js`

Integration point: `ConsensusFinality.recordOwnerAuthorizedCommitment()` / `recordOwnerAuthorizedCheckpoint()` on the real finality path (`node/consensus-finality.js`). A valid owner quorum is required before a commitment is recorded. No Genesis, consensus rules, or Mainnet changes are made. Production signing remains gated.
