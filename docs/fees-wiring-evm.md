# Fees Wiring + EVM (B105)

## Wiring
- `node/fee-wiring.js` orchestrates send -> accept -> execute -> settle.
- Fees computed once via `dynamic-unified-fees.js`; charged once; excess refunded.
- Durable store records each step; restart reloads state; settle is idempotent.

## Failure
- On failed execution, only actual consumed cost is charged; remainder refunded; amount refunded; state becomes failed.

## EVM
- EVM transactions use the same lifecycle with gas as resource units; fee applied once; burn split once.

## Verification
- Multi-transaction final balances checked (validators/treasury/burn).