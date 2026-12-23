# Ethereum Wallet and Contract Compatibility

**Enforced by:** `tests/wallet-compat.test.js`. If you change the JSON-RPC surface, update this matrix and that test in the same change.
**Scope:** the EVM JSON-RPC endpoint on chains with an explicit state-root version (Testnet). Native SNN wallet transactions (`/tx`) are covered by `wallet-api.test.js` and `wallet-network-integration.test.js`.

## Transactions

| Transaction | Result | Notes |
|---|---|---|
| Legacy EIP-155 value transfer, signed by an external library (`@ethereumjs/tx`) | ✅ accepted | The full wallet send flow is tested |
| Legacy transfer signed for another chain (e.g. Ethereum mainnet) | ❌ rejected | Replay protection |
| Pre-EIP-155 unprotected signature (`v` = 27/28) | ❌ rejected at RPC | Was **accepted** before this change. The block-level rule is tracked separately (see below) |
| Call data (ERC-20 `transfer`, any contract call) | ❌ rejected | `only plain value transfers are supported` |
| Contract creation | ❌ rejected | `contract creation is not supported` |
| EIP-1559 / EIP-2930 typed transactions (plain transfer) | ✅ accepted | Signed by the wallet, fee fields checked against the fixed gas price. See [protocols/typed-transactions-v1.md](protocols/typed-transactions-v1.md) |
| Gas price different from the Testnet price | ❌ rejected | Fixed gas price policy |

## JSON-RPC methods

| Method | Status |
|---|---|
| `eth_chainId`, `net_version`, `web3_clientVersion` | ✅ |
| `eth_blockNumber`, `eth_gasPrice`, `eth_getBalance`, `eth_getTransactionCount` (`latest`/`pending`) | ✅ |
| `eth_estimateGas`, `eth_call` | ✅ plain transfers only |
| `eth_sendRawTransaction`, `eth_getTransactionReceipt` | ✅ |
| `eth_getTransactionByHash` | ✅ | Committed transaction, or the mempool entry with `blockHash`/`blockNumber`/`transactionIndex` `null`; `null` for an unknown hash |
| Batch requests (≤100), string or numeric ids | ✅ |
| `eth_getBlockByNumber` (`latest`, `pending`, `earliest`, retained hex height) | ✅ header only | No `baseFeePerGas`, so wallets keep legacy pricing; full transaction objects are refused |
| `eth_getBlockByHash` | ❌ `-32601` |
| `eth_getCode` | ✅ always `0x` | Accurate while no contract code exists |
| `eth_feeHistory`, `eth_maxPriorityFeePerGas` | ❌ `-32601` |
| `eth_getLogs` | ❌ `-32601` |
| `eth_accounts` | ✅ `[]` | The node holds no keys |
| `eth_syncing` | ✅ `false` | Startup replays a bounded local history before serving |

## What this means for wallets and contracts

- **Libraries (ethers.js, viem, web3.js) with a raw signed legacy transaction:** compatible for SNN transfers, provided they set `type: 0` and use the node's gas price.
- **Browser wallets such as MetaMask:** **network setup and legacy sends are supported.** The four calls below now answer, so a wallet can add the network and sign a legacy transfer:
  - `eth_getBlockByNumber` for `latest` (header carries `baseFeePerGas` equal to the fixed gas price, so a 1559 wallet charges exactly the node's price);
  - `eth_getCode` returning `0x`, which is accurate while contracts do not exist;
  - `eth_accounts` returning `[]`;
  - `eth_syncing` returning `false`.
  A wallet can now follow its own transaction to confirmation: `eth_getTransactionByHash` answers for a pending mempool entry (with the mined fields `null`) and for a committed block, and `eth_getTransactionReceipt` takes over once the block is committed. Typed transactions (0x01, 0x02) are accepted for plain transfers. Full transaction objects (`eth_getBlockByNumber` with `true`) are refused rather than approximated.
- **Smart contracts (ERC-20, ERC-721, any Solidity):** **not supported.** The node executes plain transfers only; contract execution, logs and receipts with logs do not exist. This is a product decision, not a test gap.

## Open item

`applyTransferEntry` (block execution) still accepts an unprotected `v` = 27/28 entry if a proposer includes one directly. Rejecting it is a consensus-rule change, so it is tracked separately and should go together with a check that no committed Testnet block contains such an entry.
