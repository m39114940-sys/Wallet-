# EVM Fee Block Path (B106)

## Block path
- `node/evm-fee-block.js` executes SNN transfers and EVM transactions in one block.
- Before execution: balance check, SNN fee + gas, recorded in durable store.
- After execution: refund excess, burn 5% once, 90/5/5 split, receipt with actual gas.
- On failure: actual cost only, state failed, no state root corruption.
- Restart: confirmed/failed transactions are skipped (no double charge).
- Two executors with same input yield same state root.