# B106 Report — EVM Fee Block Path

## 1. Objective
Integrate EVM fees into block path with refund, burn, restart safety, state root consistency.

## 2. Files
- `node/evm-fee-block.js`
- `tests/security/b106-evm-fee-block.test.js`
- `scripts/b106-evm-fee-soak.mjs`
- `docs/evm-fee-block-path.md`

## 3. Reviewed files
- `node/chain-node.js`, `evm/execute.js`, `node/fee-wiring.js`, `node/dynamic-unified-fees.js`, `node/durable-transaction-store.js`.

## 4. Fixes
- Added block executor service.

## 5. Tests
- B106 targeted: 5/5 pass.
- Full suite: 2748 tests, 2744 pass, 0 fail, 4 skip.

## 6. Vulnerabilities
- Confirmed: no double charge; state root equality. Potential: production integration.

## 7. No feature breakage
- Approved numbers unchanged.

## 8. Security checks
- No new crypto.

## 9. Owner decisions
- Production integration and Windows CI remain.