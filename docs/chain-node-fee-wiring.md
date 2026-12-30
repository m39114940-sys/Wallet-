# Chain-Node Fee Wiring (B107)

## Changes
- `node/chain-node.js`: `#feeHoldAmount` and SNN admission now use `computeUnifiedFee` from `dynamic-unified-fees.js`.
- `chain/core.js`: EVM execution fees use actual gas from `evmExecutionResults` when available; `settleEconomics` moved after EVM processing.
- Durable store and fee holds already persist before financial effects.

## Verification
- In-process tests exercise SNN and EVM paths through ChainNode.