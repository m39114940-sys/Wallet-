# Typed Transactions v1 (EIP-2930 / EIP-1559)

Stage 11 adds EIP-2718 typed transaction decoding to the Testnet EVM plain-transfer path.

- Type `0x01` (EIP-2930 access list) and type `0x02` (EIP-1559 fee market) are decoded by `evm/typed-tx.js` and applied through `applyTransferEntry`.
- The sender is recovered from the signature; unsigned sender fields are not trusted.
- Type 1 follows the fixed Testnet gas-price policy.
- Type 2 uses the dynamic base fee carried by the block, derived deterministically from the parent block's gas usage:
  `effectiveGasPrice = min(maxFeePerGas, baseFeePerGas + maxPriorityFeePerGas)`.
- Legacy Type 0 also follows the fixed Testnet gas-price policy.
- Unknown types, extra fields, invalid fee caps, invalid access lists, bad signatures, wrong chain IDs, and nonce mismatches are rejected.

## Fee-market status (corrected)

The dynamic fee market is active only for Type 2 transactions. Legacy Type 0 and Type 1 are not dynamically repriced. The phrase "the dynamic base fee and priority-fee market are implemented" applies only to Type 2, not all EVM transaction types.

The EVM path currently supports plain value transfers only. It does not yet provide general contract execution, opcode/storage metering, or a complete EVM-to-SNN validator/treasury settlement bridge. The `splitFee` helper is not proof that the fee split is wired into account settlement.

See [dynamic-fee-market.md](dynamic-fee-market.md) for exact current behavior and [unified-fee-protocol-v1.md](unified-fee-protocol-v1.md) for the future cross-runtime model.

## Reorg handling

Typed transactions follow the same reorg path as legacy transfers: receipts are derived from committed blocks via `syncReceiptIndex`; a replaced block removes its receipts; account nonce and balance are restored by replaying the surviving chain; after a reorg, a transaction may be submitted again.
