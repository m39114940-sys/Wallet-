# Typed Transactions v1 (EIP-2930 / EIP-1559)

Stage 11 adds acceptance of EIP-2718 typed transactions on the real EVM path:

- Type `0x01` (EIP-2930 access list) and type `0x02` (EIP-1559 fee market) are decoded by `evm/typed-tx.js`. Plain transfers use `applyTransferEntry`; typed calls and creation with calldata use `applyEvmEntry` through the same block and mempool paths as legacy contract transactions.
- The sender is recovered from the signature; no base-fee market and no burn are introduced.
- Fees for type 1 follow the legacy fixed gas price. Type 2 (EIP-1559) uses the dynamic base fee of the block: `effectiveGasPrice = min(maxFeePerGas, baseFeePerGas + maxPriorityFeePerGas)`, with `baseFeePerGas` derived from the parent block's gas usage. See `docs/protocols/dynamic-fee-market.md`.
- Strict validation: unknown type, extra fields, `maxPriorityFeePerGas > maxFeePerGas`, `maxFeePerGas < gasPriceBase`, invalid or oversized access list, bad signature, wrong chain id, and nonce mismatch are rejected.
- `checkEvmEntryShape` allows only the fields valid for each type: `{typed, chainId, nonce, gasLimit, to, value, v, r, s, accessList}` plus `gasPrice` for type 1, or `maxFeePerGas` and `maxPriorityFeePerGas` for type 2. A typed entry never carries extra keys, so the block hash commits to exactly what was signed.
- `baseFeePerGas` in the block header is the dynamic base fee for the block, computed from the parent block via `nextBaseFee`. A 1559 wallet computes the same fee the node charges. The base fee is burned; the priority fee is the tip.

## Why the fee market is still deferred

The dynamic base fee and priority-fee market are now implemented for type 2 transactions (see `docs/protocols/dynamic-fee-market.md`). Legacy and type 1 transactions keep the fixed gas price.

## Reorg handling (Stage 12)

Typed transactions follow the same reorg path as legacy transfers: receipts are derived from the committed blocks via `syncReceiptIndex`, so a replaced block removes its receipts; account nonce and balance are restored by replaying the surviving chain; after a reorg the transaction can be submitted again once.