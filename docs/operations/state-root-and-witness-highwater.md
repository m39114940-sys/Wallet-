# State root checks and the durable witness high-water journal

This page describes two startup and signing guards. Neither changes Genesis, the
economics, or the block format.

## State root checks

- `commitBlock` refuses a block whose `stateRoot` does not match `stateRootOf(state, genesis)`
  with `BAD_STATE_ROOT`. A block without a root on a state-root-enabled chain is refused too.
- `init()` replays the stored chain (json or block log) and compares the last block's root with the
  replayed state. A mismatch stops startup. The root is also covered by the block certificate, so a
  changed root can be caught by the certificate check first.
- `adoptSyncedChain` runs the same check before a peer's chain is adopted.

## Durable witness high-water journal

`node/witness-highwater-store.js` keeps one append-only journal per node,
`<dataDir>/witness-highwater.log`. Every entry is a JSON line
`{v, chainId, height, round, kind, at}` where `kind` is `proposal` or `vote`.

- `record()` appends the entry and calls `fsync` before the signer runs, so a crash cannot lose it.
- `assertAbove()` refuses a slot at or below the highest recorded `(height, round)` with
  `WITNESS_ROLLBACK`. A repeated slot is refused as well, which prevents double signing for one round.
- `load()` ignores a torn last line (a crash during write) and refuses a journal that decreases.

`ChainNode.assertWitnessEpoch({kind, height, round})` records the slot. `chain/consensus.js` calls it
right before signing a proposal and right before signing a vote, so a validator that restarts from an
old backup cannot sign for a slot it already used.

## What is not covered

The fence is wired into the local validator proposal and vote path. The remote signer and HSM path
keeps its own journal, and joining the two needs the independent signer contract.
