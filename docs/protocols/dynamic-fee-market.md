# Dynamic EVM fee market — current behavior and limits

**Scope:** current Testnet EVM plain-transfer path only. This document is subordinate to [Unified Fee Protocol v1](unified-fee-protocol-v1.md) for the future cross-runtime model. It does not activate that model.

## Current Type 2 formula

- `target = blockGasLimit / 2`.
- `nextBaseFee` is derived from the parent block's base fee and parent gas usage.
- Above target, the base fee increases proportionally, with a maximum increase of 12.5% per block.
- Below target, it decreases proportionally and never falls below `MIN_BASE_FEE`.
- `effectiveGasPrice = min(maxFeePerGas, baseFee + maxPriorityFeePerGas)`.
- A Type 2 transaction is rejected if its max fee is below the block base fee.

All calculations use integer `BigInt` arithmetic. The block proposer cannot choose the base fee: `applyBlock` checks it against the value derived from the parent.

## Actual supported transaction behavior

| Transaction type | Current Testnet behavior |
|---|---|
| Legacy Type 0 | Fixed Testnet gas price; the signed transaction representation does not expose the dynamic Type 2 fee fields |
| Type 1 (EIP-2930) | Fixed Testnet gas price |
| Type 2 (EIP-1559) | Parent-derived dynamic base fee plus signed max-priority fee cap |

The current EVM path supports plain value transfers only. Each accepted transfer uses `INTRINSIC_GAS`; this is not evidence of general smart-contract opcode/storage metering. Contract calls and creation are not supported by this path.

## Charging and settlement status

- `applyTransferEntry` deducts `INTRINSIC_GAS × effectiveGasPrice` from the sender's EVM account.
- `splitFee` is a pure helper; it is not currently wired into EVM account settlement.
- There is no implemented EVM-account-to-SNN-ledger bridge for validator or treasury payouts.
- Therefore this document does **not** claim that EVM fees are currently distributed 85/10/5, or that the helper's burn/tip breakdown is fully reflected in supply accounting.
- SNN v1.1's 90/5/5 settlement is a separate ledger path. Do not combine EVM base-unit amounts with SNN micro-SNN accounting without an explicit conversion and settlement adapter.
- The EVM path currently charges the declared transfer's intrinsic gas; general execution-failure refunds and actual contract gas metering remain future work because contract execution is not enabled here.

## Consensus and compatibility rules

- A block carrying `baseFeePerGas` must carry exactly the value derived from its parent.
- Once a parent carries a base fee, the following block cannot omit it.
- The current EVM gas limit and base price are Testnet policy values only.
- Do not change historical block interpretation or silently migrate Type 0/Type 1 transactions.
- Any future transition to the unified three-factor model requires a separately approved fee-version/activation boundary and regression tests across all nodes.

## Canonical future direction

The future cross-runtime fee model has three inputs: measured resources, deterministic congestion, and user-signed priority. See [unified-fee-protocol-v1.md](unified-fee-protocol-v1.md). The reference calculation primitive is `econ/unified-fees.js`; it is not yet consensus-active.
