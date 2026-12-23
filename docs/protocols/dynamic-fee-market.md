# Dynamic fee market

## Formulas

- `target = gasLimit / 2`
- `nextBaseFee`:
  - if `parentGasUsed > target`: `parentBaseFee + parentBaseFee * (parentGasUsed - target) / (target * 8)` (max +12.5%)
  - if `parentGasUsed < target`: `parentBaseFee - parentBaseFee * (target - parentGasUsed) / (target * 8)`, floor `MIN_BASE_FEE`
  - otherwise unchanged
- `effectiveGasPrice = min(maxFeePerGas, baseFee + maxPriorityFeePerGas)`; throw if `maxFeePerGas < baseFee`
- `splitFee`: `burned = baseFee * gasUsed`, `tip = (effectiveGasPrice - baseFee) * gasUsed`

## Constants

- `MIN_BASE_FEE = 1` (base units per gas). Non-zero on purpose.
- Block gas limit and per-tx gas limit come from `TESTNET_GAS_POLICY`.

## Burn and tip

- The sender is charged `effectiveGasPrice * gasUsed` once.
- `burned` leaves supply (no account receives it).
- `tip` goes to the miner/validator account.
- Failed execution after it starts refunds unused gas; fees are charged only once.

## Legacy and typed transactions

- Legacy (type 0) and type 1 keep the fixed gas price.
- Type 2 (EIP-1559) uses the dynamic base fee of the block it enters.