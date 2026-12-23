# Typed Transactions v1 (EIP-2930 / EIP-1559)

Stage 11 adds acceptance of EIP-2718 typed transactions on the real EVM path:

- Type `0x01` (EIP-2930 access list) and type `0x02` (EIP-1559 fee market) are decoded by `evm/typed-tx.js` and applied through the same `applyTransferEntry` path as legacy transfers.
- The sender is recovered from the signature; no base-fee market and no burn are introduced.
- Fees remain fixed: `TESTNET_GAS_POLICY.gasPriceBase` is the actual price charged (`INTRINSIC_GAS * gasPriceBase`), identical to legacy. No double charge.
- Strict validation: unknown type, extra fields, `maxPriorityFeePerGas > maxFeePerGas`, `maxFeePerGas < gasPriceBase`, invalid or oversized access list, bad signature, wrong chain id, and nonce mismatch are rejected.
- `checkEvmEntryShape` allows only the fields valid for each type: `{typed, chainId, nonce, gasLimit, to, value, v, r, s, accessList}` plus `gasPrice` for type 1, or `maxFeePerGas` and `maxPriorityFeePerGas` for type 2. A typed entry never carries extra keys, so the block hash commits to exactly what was signed.
- `baseFeePerGas` in the block header equals `gasPriceBase`, so a 1559 wallet computes the same fee the node charges. It is informational only; nothing is burned.

## Why the fee market is still deferred

EIP-1559's dynamic base fee and priority-fee market are deliberately not implemented: the Testnet gas policy fixes a single `gasPriceBase`, and changing that is an economic decision reserved for a later stage. Typed transactions are accepted for wallet compatibility only; their fee fields are validated against `gasPriceBase` but do not alter pricing.

## Reorg handling (Stage 12)

Typed transactions follow the same reorg path as legacy transfers: receipts are derived from the committed blocks via `syncReceiptIndex`, so a replaced block removes its receipts; account nonce and balance are restored by replaying the surviving chain; after a reorg the transaction can be submitted again once.
