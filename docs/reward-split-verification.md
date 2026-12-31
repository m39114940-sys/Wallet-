# Reward Split Verification (B110)

## Scope
Numeric verification of the 90/5/5 fee split across real multi-node P2P blocks, phone mining supervisor wiring into the real node path, and reward safety on restart/reorg.

## Tests
- `tests/integration/b110-reward-split.test.js` (3 tests):
  - `B110: numeric fee split 90/5/5 across real nodes`: 3 real validators + relay, economics enabled (state root v1, hybrid-v1 rules, easy PoW target), primer tx seals block 1 (parent = genesis, no certificate, validator share falls back to treasury), then 2 measured txs land in block 2 whose parent carries a certificate. Asserts treasury delta = 5% of 2000 micro, validator delta = 90% of 2000 micro, burn = 5% of 2000 micro, and validators + treasury + burn = feeTotal exactly (no leak, no minting).
  - `B110: phone mining supervisor wired into real node`: spawns a real validator node, asserts `/status.phoneMiningSupervisor === true` and `/phone-mining/status` responds.
  - `B110: restart keeps state and no duplicate payment`: kills node 0, restarts on same data dir, asserts no duplicate reward claim (idempotency via shareId).

## Soak
- `scripts/b110-reward-split-soak.mjs`: 3 nodes, economics enabled, primer + 2 measured txs, waits for height 2, verifies treasury delta 100 micro, validator delta 1800 micro, conservation exact, single root.

## Node wiring
- `node/chain-node.js` imports and instantiates `PhoneMiningSupervisor` in `init()` with data-dir file path, auto-starts, ticks in the timer, exposes `/status.phoneMiningSupervisor`, `/phone-mining/status`, `/mining/phone/status`, and cleans up on init failure.
- Reward claim store call receives `idempotencyKey` derived from shareId.

## Not checked
- Windows CI, real devices, Mainnet. No Genesis/economics change beyond enabling existing economics config for the test node. No new financial feature.