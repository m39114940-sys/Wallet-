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

## The base fee is fixed by the parent

- A block that carries `baseFeePerGas` must carry exactly `nextBaseFee` of its parent.
- `parentGasUsed` is the gas the parent's EVM entries used (every transfer uses `INTRINSIC_GAS`).
- Once a chain carries a base fee, every following block must carry it too. A block without it is rejected.
- A node that accepts a block with any other base fee would let a proposer set fees, so the rule is enforced in `applyBlock`.

## Burn and tip

- The sender is charged `effectiveGasPrice * gasUsed` once.
- `burned` leaves supply (no account receives it).
- `tip` leaves supply too at this stage: EVM fees are burned in full, because EVM accounts have no path to a validator account yet. Block rewards pay validators. Crediting the tip needs an EVM-to-ledger bridge and is tracked in the gap matrix.
- Failed execution after it starts refunds unused gas; fees are charged only once.

## Legacy and typed transactions

- Legacy (type 0) and type 1 keep the fixed gas price.
- Type 2 (EIP-1559) uses the dynamic base fee of the block it enters.