# State root and witness high-water (P0-B)

## State root
- Each committed block on a state-root-enabled chain carries `stateRoot`.
- `node/chain-node.js` rejects a block whose root does not match the resulting state with `BAD_STATE_ROOT`.
- On startup the node replays the chain and verifies the stored tip root matches the replayed state.

## Witness high-water
- `node/witness-highwater-store.js` persists the highest witnessed epoch per validator.
- Writes are atomic and fsynced.
- Any signature or vote below the recorded high-water is rejected with `WITNESS_ROLLBACK`.
- The store is loaded during node startup and used by the signing/voting path.
