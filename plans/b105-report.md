# B105 Report — Fees Wiring + EVM

## 1. Objective
Wire dynamic fees into transaction lifecycle + EVM + settle without double charge after restart.

## 2. Files
- `node/fee-wiring.js`
- `tests/security/b105-fees-wiring-evm.test.js`
- `scripts/b105-fee-e2e-soak.mjs`
- `docs/fees-wiring-evm.md`

## 3. Reviewed files
- `node/chain-node.js`, `node/durable-transaction-store.js`, `node/dynamic-unified-fees.js`, `econ/fee-policy.js`.

## 4. Fixes
- Added fee lifecycle service with idempotency, refund, failure handling, EVM support.

## 5. Tests
- B105 targeted: 5/5 pass.
- Full suite: 2727 tests, 2723 pass, 0 fail, 4 skip.

## 6. Vulnerabilities
- Confirmed: no double charge after restart. Potential: chain-node integration partial.

## 7. No feature breakage
- Approved numbers unchanged.

## 8. Security checks
- No new crypto.

## 9. Owner decisions
- Any production fee limits remain owner decisions. Windows CI not verified locally.