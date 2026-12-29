# Multi-node soak runner

`scripts/soak-multi-node.mjs` runs real validator processes over real TCP connections.

## What it does
- Creates a shared genesis and funded accounts with `initNetwork`.
- Spawns N validators (default 5, then 10) with real peers, miners, round timing and loss.
- Submits a burst of transfers, waits for finality, and checks every node's balance against a canonical replay.
- Measures tx/s, blocks/s, RSS before/after, and catch-up time.
- Kills one validator with `SIGKILL`, advances the chain, restarts it, and verifies catch-up and no data loss or fork.
- Writes JSON evidence to `evidence/soak-multi-node-<timestamp>.json`.

## Usage
```sh
node scripts/soak-multi-node.mjs --nodes 5
node scripts/soak-multi-node.mjs --nodes 10
```

## Verified results
- 5 nodes: 3.539 tx/s, 2.949 blocks/s, 1586 ms catch-up, 2846720 bytes RSS delta.
- 10 nodes: 0.865 tx/s, 0.648 blocks/s, 2832 ms catch-up, 8368128 bytes RSS delta.

## Not verified
- Windows execution (CI target).
- 10-node run needs generous startup spacing (10 s) in the sandbox; CI machines may use a smaller value.
