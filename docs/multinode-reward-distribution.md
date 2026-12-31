# Multinode Reward Distribution (B109)

## Test
- `tests/integration/b109-reward-distribution.test.js`: 3 real validators + relay, 2 transfers, height >= 2, identical tip hash.
- Soak: `scripts/b109-reward-soak.mjs` (3 transfers, height 2, one root).

## Not checked
- Exact reward/fee numeric split (90/5/5) per miner/treasury/burn not asserted in this run.
- Phone mining supervisor integration remains service-level.
- Windows CI.