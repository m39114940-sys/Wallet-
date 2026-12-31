# Piece 25/26: EVM Determinism and Wallet Compatibility Conformance

**Enforced by:** `tests/piece25-evm-multi-node-determinism.test.js`, `tests/piece25-wallet-compatibility.test.js`, and `tests/piece26-evm-rpc-error-shape.test.js`.
**Scope:** EVM paths on state-root chains only (Testnet chain ID `20261122`). Piece 25 added determinism and wallet conformance tests and this table. Piece 26 adds structured `error.data.reason` codes for the remaining RPC decode errors, validates EIP-55 checksums on mixed-case RPC addresses, and pins the unsupported EIP-191/EIP-712 response. No default flags, Genesis, consensus rules, signing, or economics changed. `EVM_TX_ENABLED` stays `false`.

## Part A: two-node determinism

The deterministic test uses two independent `ChainNode` instances with fixed validator seed keys, fixed EVM keys, fixed genesis and block timestamps. It uses no timers, `Date.now`, network, or external RPC. Five blocks cover legacy, EIP-1559, EIP-2930 with a non-empty access list, contract creation, successful calls with a log, a failing call (invalid opcode), out-of-gas, and revert.

Each round asserts byte equality for block hash, state root (including EVM root), receipts root, logs bloom, transaction hashes, every receipt field, and gas used. Three fresh rounds from the same starting state must produce identical artifacts. Out-of-order and duplicate block delivery return `behind, synced` or `known` and end on the same state root. A validly certified block with a divergent state root fails closed with `BAD_STATE_ROOT` and leaves the node at its previous state.

## Part B: wallet compatibility inputs

Common wallet and library payloads are built offline with `@ethereumjs/tx`. No browser wallet, network, or external RPC was used.

| Input form | Expected result | Reason code | Notes |
|---|---|---|---|
| Legacy EIP-155 transfer (`@ethereumjs/tx`, ethers/MetaMask-style fields), lowercase or uppercase raw `0x` hex | Accepted and normalized | — | Returns the lowercase keccak-256 raw transaction hash; tx/receipt fields are lowercase `0x` hex; pending `blockHash`, `blockNumber`, `transactionIndex` are present and `null`. |
| EIP-1559 type `0x02` transfer/call (fixed Testnet base fee, zero priority fee) | Accepted and normalized | — | Tx view includes `type: 0x2`, `chainId`, `maxFeePerGas`, `maxPriorityFeePerGas`, `accessList`; fee is checked against the block base fee. |
| EIP-2930 type `0x01` with a non-empty access list | Accepted and normalized | — | Tx view includes `type: 0x1`, `chainId`, `gasPrice`, lowercase `address` and `storageKeys`; intrinsic gas includes 2,400 per address and 1,900 per key. |
| Legacy contract creation (`to` missing/null, initcode in `data`) | Accepted and normalized | — | Pending tx and receipt have an explicit `to: null`; receipt has a deterministic `contractAddress`; deployment address matches `keccak(rlp(sender, nonce))`. |
| Contract call that emits `LOG1` | Accepted and normalized | — | Logs have lowercase address/topics, `removed: false`, `logIndex`, block and transaction fields; header `logsBloom` and `receiptsRoot` match derived receipts. |
| Checksummed (valid EIP-55 mixed case), lowercase, and uppercase addresses | Accepted and normalized | — | Lowercase and uppercase inputs stay accepted without a checksum check. A mixed-case address must match its EIP-55 checksum; valid mixed-case is accepted and folded to lowercase; outputs use lowercase. |
| Mixed-case address with an invalid EIP-55 checksum | Rejected | `BAD_ADDRESS_CHECKSUM` (`INVALID_PARAMS -32602`) | Message: `address checksum is invalid`. Applies to all RPC address inputs: `eth_getBalance`, `eth_getTransactionCount`, `eth_getCode`, `eth_call`/`eth_estimateGas` `from`/`to`, and `eth_getLogs` `address` (single and array). |
| Hex quantity input (`0x0`, `0x00`, `0x1`) and output | Accepted; output is canonical lowercase | — | Quantities are parsed as `BigInt`; leading zeros are accepted on input and outputs use no leading zeros. `eth_getBalance`, `eth_call` and `eth_estimateGas` use exact values. |
| Hex data: zero-length `0x`, uppercase even-length data, absent `data`/`input` | Accepted and normalized | — | Zero-length and missing calldata become `0x`; uppercase data is lowercased. `data` and `input` must match when both are present. |
| Quantity or value above `2^53` (for example 1,000 SNN balance, 500 SNN call value) | Accepted; exact hex output | — | Big values use `BigInt` and are not represented as JSON numbers; balance output equals the exact allocation. |
| JSON-RPC block and lookup result shapes | Documented shapes | — | Block hash, parent hash, roots and tx hashes are `0x` + 32 bytes; `logsBloom` is `0x` + 256 bytes; `uncles: []`; unknown block/tx/receipt return an explicit `result: null`; pending receipt returns `result: null`; committed receipts contain `status`, `gasUsed`, `cumulativeGasUsed`, `effectiveGasPrice`, `baseFeePerGas`, `contractAddress`, `logs`, `logsBloom`, `type`. |
| EIP-191/EIP-712 message signing (`personal_sign`, `eth_sign`, `eth_signTypedData`, `eth_signTypedData_v3`, `eth_signTypedData_v4`) | Rejected | `METHOD_NOT_FOUND` (`-32601`, with `error.data.reason: "METHOD_NOT_FOUND"`) | Node holds no keys (`eth_accounts` is `[]`). Pinned exact response: `{"jsonrpc":"2.0","id":<id>,"error":{"code":-32601,"message":"Method not found","data":{"reason":"METHOD_NOT_FOUND"}}}`. Signing stays unsupported and open. |
| Bad legacy chain id (signed for Ethereum mainnet) | Rejected | `BAD_CHAIN` (`INVALID_PARAMS -32602`) | Message: `transaction cannot be decoded`. |
| Bad typed chain id (type `0x01` or `0x02`) | Rejected | `BAD_CHAIN` (`INVALID_PARAMS -32602`) | Message: `cannot decode`. |
| Wrong legacy `v` (for example 29 or 26) | Rejected | `BAD_SIGNATURE` (`INVALID_PARAMS -32602`) | Message: `transaction cannot be decoded`. |
| Wrong typed parity (`yParity = 2`) or leading-zero parity encoding | Rejected | `BAD_SIGNATURE` (`INVALID_PARAMS -32602`) | Message: `cannot decode`. |
| Pre-EIP-155 unprotected legacy signature (`v` = 27/28) | Rejected | `UNPROTECTED_SIGNATURE` (`INVALID_PARAMS -32602`) | Message: `transaction must be EIP-155 replay-protected`. Block execution still has the older separate rule noted below. |
| High-s legacy signature (`s > secp256k1n/2`) | Rejected | `BAD_EVM_TX` (`TX_REJECTED -32000`) | Message: `transaction signature cannot be verified for this chain`; inner `BAD_SIGNATURE` is not exposed in `error.data.reason`. Never enters the mempool. |
| Nonce too low | Rejected | `BAD_EVM_TX` (`TX_REJECTED -32000`) | Message: `nonce 0 is lower than the account nonce 1`; inner `NONCE_TOO_LOW` is only in the message. |
| Nonce too high | Rejected | `BAD_EVM_TX` (`TX_REJECTED -32000`) | Message: `nonce 5 is higher than the account nonce 1`; inner `NONCE_TOO_HIGH` is only in the message. |
| Gas limit below intrinsic (`20,000` for a plain transfer) | Rejected | `BAD_EVM_TX` (`TX_REJECTED -32000`) | Message: `gas limit is below the transfer's intrinsic gas`; inner `GAS_TOO_LOW` is only in the message. |
| Legacy gas price different from the Testnet price | Rejected | `BAD_GAS_PRICE` (`INVALID_PARAMS -32602`) | Message: `gas price must equal the Testnet gas price`. |
| EIP-2930 gas price different from the Testnet price | Rejected | `BAD_GAS_PRICE` (`INVALID_PARAMS -32602`) | Message: `gas price mismatch`. |
| Malformed raw hex: odd length, `0xzz`, non-string, `null`, `undefined` | Rejected | `BAD_RAW` (`INVALID_PARAMS -32602`) | Message: `raw transaction must be a 0x-prefixed hex string`. |
| Zero-length raw transaction (`0x`) | Rejected | `BAD_RAW` (`INVALID_PARAMS -32602`) | Same message as malformed raw hex. A zero-length `eth_call` data field (`0x`) is accepted instead. |
| Unsupported transaction type `0x03` | Rejected | `BAD_TYPE` (`INVALID_PARAMS -32602`) | Message: `only legacy transactions are supported`. |
| Truncated or trailing-byte typed payload (`0x02`, valid type-2 raw plus `00`) | Rejected | `BAD_DECODE` (`INVALID_PARAMS -32602`) | Message: `cannot decode`. |
| EIP-1559 `maxPriorityFeePerGas > maxFeePerGas` | Rejected | `BAD_PRIORITY` (`INVALID_PARAMS -32602`) | Message: `cannot decode` (RLP-level decode guard). |
| EIP-1559 `maxFeePerGas` below the Testnet base fee | Rejected | `BAD_FEE` (`INVALID_PARAMS -32602`) | Message: `max fee too low`. |
| Insufficient balance for value plus fee | Rejected | `BAD_EVM_TX` (`TX_REJECTED -32000`) | Message: `balance is below the amount plus fee`; never enters the mempool. |
| `eth_call` / `eth_estimateGas` invalid encodings | Rejected | `BAD_CALL_DATA` / `INVALID_HEX_QUANTITY` / `BAD_CALL_GAS` / `BAD_BLOCK_TAG` | Odd-length data or mismatched `data`/`input` gives `BAD_CALL_DATA`; bad quantity gives `INVALID_HEX_QUANTITY`; zero gas gives `BAD_CALL_GAS`; a non-latest call tag gives `BAD_BLOCK_TAG`. |
| `eth_call` with `data: 0x` or missing data | Accepted | — | Zero-length calldata is normalized to `0x`; an EOA call returns `0x`. |
| Invalid address in an `eth_getLogs` filter | Rejected | `BAD_FILTER_ADDRESS` (`INVALID_PARAMS -32602`) | Message: `address must be a 0x-prefixed 20-byte hex string`. A mixed-case address with a bad EIP-55 checksum in the filter returns `BAD_ADDRESS_CHECKSUM` instead. |

## Still open (deliberately not touched)

- **Admission failures collapse inner reasons:** high-s `BAD_SIGNATURE`, `NONCE_TOO_LOW`, `NONCE_TOO_HIGH`, `GAS_TOO_LOW` and `INSUFFICIENT_BALANCE` still return `BAD_EVM_TX` in `error.data.reason` at admission. Piece 26 does not change admission, mempool limits, or consensus behaviour.
- **EIP-191/EIP-712 message signing:** not implemented; the node holds no keys and signing changes are out of scope. `personal_sign`, `eth_sign`, `eth_signTypedData`, `eth_signTypedData_v3`, and `eth_signTypedData_v4` return the pinned `METHOD_NOT_FOUND` response above.
- **Real wallets and public RPC:** no MetaMask/Trust/Binance browser test or external RPC was used. The vectors are offline `@ethereumjs/tx` and JSON-RPC shapes only; real browser-wallet compatibility is still not claimed.
- **Historical state and proofs:** `eth_getBalance`/`eth_getTransactionCount` support only `latest` and `pending`; `eth_getProof`, tracing, and historical state calls remain unsupported.
- **Block format:** `transactionsRoot` in the RPC header remains the block's SNN Merkle root; fixing it would change the block format and is not touched.
- **Pre-EIP-155 block rule:** `applyTransferEntry` still accepts a direct block entry with `v` 27/28 if a proposer includes it; rejecting it is a consensus-rule change tracked separately (existing note in [wallet-compatibility.md](../wallet-compatibility.md)).
- **Other RPC parameter errors:** only the decode errors, filter address shape, and address checksum rule listed above changed. Other pre-existing RPC parameter errors keep their current shape unless listed in this table.
- **Flags unchanged:** `EVM_TX_ENABLED` stays `false`; Genesis, consensus rules, election/validator modules (Pieces 20/21/22), Mainnet activation, transactionsRoot/block format, signing, SNN economics, and the bridge stance are untouched.

## New stable reason codes

Piece 26 adds one new code: `BAD_ADDRESS_CHECKSUM` (`INVALID_PARAMS -32602`).

Piece 26 also exposes existing stable codes in `error.data.reason` on RPC decode errors where they were previously missing: `BAD_RAW`, `BAD_CHAIN`, `BAD_SIGNATURE`, `BAD_TYPE`, `BAD_DECODE`, `BAD_PRIORITY`, `BAD_FEE`, `BAD_GAS_PRICE`, `BAD_FILTER_ADDRESS`, and `METHOD_NOT_FOUND` for the unsupported signing methods. No existing JSON-RPC error code changed.

Existing codes asserted earlier remain: `UNPROTECTED_SIGNATURE`, `BAD_GAS_PRICE`, `BAD_EVM_TX`, `BAD_CALL_DATA`, `INVALID_HEX_QUANTITY`, `BAD_CALL_GAS`, `BAD_BLOCK_TAG`, `BAD_FILTER_*`, `METHOD_NOT_FOUND`, `INVALID_PARAMS`, `BAD_STATE_ROOT`, and the delivery outcomes `behind, synced` / `known`.
