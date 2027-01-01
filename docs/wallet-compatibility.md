# Ethereum Wallet and Contract Compatibility

**Enforced by:** `tests/wallet-compat.test.js`, `tests/piece23-evm-rpc-recovery.test.js`, `tests/piece24-evm-read-api.test.js`, `tests/piece25-wallet-compatibility.test.js`, and `tests/piece26-evm-rpc-error-shape.test.js`. If you change the JSON-RPC surface, update this matrix, [evm/06-wallet-compatibility-conformance.md](evm/06-wallet-compatibility-conformance.md), and those tests in the same change.
**Scope:** the EVM JSON-RPC endpoint on chains with an explicit state-root version (Testnet). Native SNN wallet transactions (`/tx`) are covered by `wallet-api.test.js` and `wallet-network-integration.test.js`.

## Transactions

| Transaction | Result | Notes |
|---|---|---|
| Legacy EIP-155 value transfer, signed by an external library (`@ethereumjs/tx`) | ✅ accepted | The full wallet send flow is tested |
| Legacy transfer signed for another chain (e.g. Ethereum mainnet) | ❌ rejected | Replay protection |
| Pre-EIP-155 unprotected signature (`v` = 27/28) | ❌ rejected at RPC | Was accepted before B36. The block-level rule is tracked separately (see below) |
| Legacy contract call with calldata | ✅ accepted | Accepted through RPC and mempool on state-root chains |
| Legacy contract creation (`to` missing/null, initcode in `data`) | ✅ accepted | EIP-3860 limit and initcode word gas apply |
| EIP-1559 / EIP-2930 typed transactions (plain transfer, call, or creation) | ✅ accepted | Signed by the wallet; fee fields checked against the fixed gas price or block base fee. See [protocols/typed-transactions-v1.md](protocols/typed-transactions-v1.md) |
| Gas price different from the Testnet price | ❌ rejected | Fixed gas price policy |

## JSON-RPC methods

| Method | Status | Notes |
|---|---|---|
| `eth_chainId`, `net_version`, `web3_clientVersion` | ✅ | |
| `eth_blockNumber`, `eth_gasPrice`, `eth_getBalance`, `eth_getTransactionCount` (`latest`/`pending`) | ✅ | |
| `eth_estimateGas` | ✅ | Plain transfers keep 21,000 gas; contract calls and creation are simulated read-only and return gas sufficient for the same path |
| `eth_call` | ✅ | Plain transfers keep the old path; contract calls return return data; reverts and out-of-gas return `TX_REJECTED` with `error.data.reason` |
| `eth_sendRawTransaction` | ✅ | Legacy and typed transfers, calls, and creation. Returns a Promise for contract entries (the HTTP server awaits it) |
| `eth_getTransactionReceipt` | ✅ | Derived from committed blocks; includes `status`, `gasUsed`, `cumulativeGasUsed`, `effectiveGasPrice`, `contractAddress`, `logs`, `logsBloom`, `type` |
| `eth_getTransactionByHash` | ✅ | Committed transaction or mempool entry with mined fields `null` |
| `eth_getTransactionByBlockHashAndIndex`, `eth_getTransactionByBlockNumberAndIndex` | ✅ | Same transaction object; `null` for an unknown block or out-of-range index |
| `eth_feeHistory` | ✅ | Derived from retained blocks and receipts; `baseFeePerGas` has one extra next-block value; optional reward percentiles; limit 1024 blocks |
| `eth_maxPriorityFeePerGas` | ✅ | `0x0` because the Testnet uses a fixed gas price |
| `eth_getLogs` | ✅ | Reads logs from derived receipts. Supports `fromBlock`, `toBlock`, `address`, `topics`; rejects unknown fields; limits: 10,000 blocks, 1,000 logs |
| `eth_getCode` | ✅ | Real code for `latest` and `pending` |
| Batch requests (≤100), string or numeric ids | ✅ | Batches containing `eth_sendRawTransaction`, `eth_call`, or `eth_estimateGas` run sequentially |
| `eth_getBlockByNumber` (`latest`, `pending`, `earliest`, retained hex height) | ✅ header and full | Header mode keeps `transactions` as SNN ids then EVM hashes. With `true`, EVM entries are full transaction objects and native SNN entries are marked `kind: "snn-native"` |
| `eth_getBlockByHash` | ✅ header and full | Same header as `eth_getBlockByNumber`, including derived `logsBloom` and `receiptsRoot`; `null` for an unknown hash |
| `eth_accounts` | ✅ `[]` | The node holds no keys |
| `eth_syncing` | ✅ `false` | Startup replays a bounded local history before serving |

## What this means for wallets and contracts

- **Libraries (ethers.js, viem, web3.js) with a raw signed legacy or typed transaction:** compatible for SNN transfers, contract calls, and creation on state-root chains, provided they use the node's gas price and chain ID.
- **Browser wallets such as MetaMask:** network setup and legacy sends are supported. `eth_getBlockByNumber`, `eth_getBlockByHash`, `eth_getCode`, `eth_accounts`, and `eth_syncing` answer so a wallet can add the network and sign a transaction. `eth_getTransactionByHash`, block-index lookups, and `eth_getTransactionReceipt` follow pending and committed transactions. Typed transactions (0x01, 0x02) are accepted for transfers, calls, and creation. `eth_feeHistory` and `eth_maxPriorityFeePerGas` answer; the suggested priority fee is zero. Browser-wallet tests were not run in this environment, so real wallet support is not claimed.
- **Smart contracts (ERC-20, ERC-721, and Shanghai Solidity):** **supported through RPC/mempool on chains with a state-root version** for Shanghai opcodes, storage, logs, receipts, revert, out-of-gas, `SELFDESTRUCT` (Shanghai rule), EIP-3860 limits, and CREATE2. Cancun features (MCOPY, TSTORE/TLOAD, EIP-6780, blobs) are not supported.
- **Limits that stay explicit:** `transactionsRoot` in the RPC header is still the block's SNN Merkle root; fixing it would change the block format. `stateRoot` is the chain's composite state root. Native SNN transaction records in full block views are marked `kind: "snn-native"` and keep SNN addresses; they are not Ethereum transactions. `eth_feeHistory` is limited to 1024 blocks and uses the chain's fixed base-fee rule. EVM mempool durability across restart is not part of part A. No eth tracing, historical state calls, or state proofs are offered. No SNN/EVM value bridge exists or is enabled.

## Notes

- `applyTransferEntry` (block execution) still accepts an unprotected `v` = 27/28 entry if a proposer includes one directly. Rejecting it is a consensus-rule change, so it is tracked separately and should go together with a check that no committed Testnet block contains such an entry.
- See [security/piece23-evm-hardening.md](security/piece23-evm-hardening.md) and [security/piece24-evm-completion.md](security/piece24-evm-completion.md) for the audits, added RPC methods, stable reason codes, and remaining work.
- Piece 25 offline conformance vectors and the exact input/result/reason-code table are in [evm/06-wallet-compatibility-conformance.md](evm/06-wallet-compatibility-conformance.md). Piece 26 adds structured `error.data.reason` codes for decode errors (bad chain id, wrong v/parity, malformed/zero-length raw, unsupported type, malformed typed, fee decode errors, invalid filter address), validates EIP-55 checksums on mixed-case RPC addresses (`BAD_ADDRESS_CHECKSUM`), and pins unsupported EIP-191/EIP-712 signing to an explicit `METHOD_NOT_FOUND` response. Lowercase and uppercase addresses keep working without a checksum check. Admission failures still collapse to `BAD_EVM_TX`; unsupported EIP-191/EIP-712 signing remains open.
