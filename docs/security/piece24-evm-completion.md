# Piece 24: EVM Phase 4 completion (part A: Ethereum read API)

## Baseline and audit

Baseline: `main` at `e6581f7b` (Piece 23 merge, PR #696).

Already on `main` before this change:

- `node/jsonrpc.js`: `eth_getBlockByNumber` header view with derived `logsBloom`, `receiptsRoot`, and EVM transaction hashes; `eth_getTransactionByHash`; `eth_getTransactionReceipt`; `eth_call`, `eth_estimateGas`, `eth_getCode`, `eth_getLogs`, and raw legacy/typed contract transactions.
- `chain/receipts.js`: derived receipts and `transactionsOfBlock`, including typed transaction objects.
- `chain/core.js`: optional base fee per block and the EVM state-root gate (`stateRootV1` / state-root version 2).
- `tests/piece23-evm-rpc-recovery.test.js`, `tests/evm-transaction-by-hash.test.js`, and `tests/evm-receipts.test.js`: contract RPC, receipt, transaction and recovery coverage.
- EVM mempool entries in `node/chain-node.js` were in-memory only; they were not included in the durable `mempool-store.js` snapshot.

Missing on `main`:

- `eth_getBlockByHash`.
- Full transaction objects in `eth_getBlockByNumber` (`true`) and transaction lookup by block hash/number and index.
- `eth_feeHistory` and `eth_maxPriorityFeePerGas`.
- Stable `error.data.reason` for the new parameter refusals and for `EVM_DISABLED`.
- `blockHash` in derived transaction/receipt/log views did not carry the `0x` prefix, and EVM transaction indexes ignored native SNN transactions earlier in the same block.

## Added in part A

- `node/jsonrpc.js`:
  - `eth_getBlockByHash(hash, full)` returns the same derived header as `eth_getBlockByNumber`, or `null` for an unknown hash. It works with full transaction objects when the second argument is `true`.
  - `eth_getBlockByNumber` keeps the existing header when the second argument is false or omitted; it now supports `true` for full transaction objects.
  - Full block views include EVM transaction objects and native SNN transaction records. Native records carry `kind: "snn-native"` and their real SNN from/to values; no `0x` address is fabricated for them.
  - `eth_getTransactionByBlockHashAndIndex` and `eth_getTransactionByBlockNumberAndIndex` return the same transaction object as `eth_getTransactionByHash`, or `null` for an unknown block or out-of-range index.
  - `eth_feeHistory(blockCount, newestBlock, rewardPercentiles?)` returns `oldestBlock`, `baseFeePerGas` (one extra next-block value), `gasUsedRatio`, and optional `reward`. Reward is the gas-weighted lowest effective priority fee for each requested percentile. It is computed from derived receipts only. `blockCount` is capped at 1024 blocks; requests beyond available history are clamped to genesis.
  - `eth_maxPriorityFeePerGas` returns `0x0`. The Testnet uses a fixed gas price base, so the suggested tip is zero.
  - New refusals carry stable `error.data.reason` codes. `EVM_DISABLED` now includes `data.reason: "EVM_DISABLED"`.
- `chain/receipts.js`:
  - Derived transaction, receipt, and log `blockHash` fields now use the `0x` prefix.
  - EVM `transactionIndex` and log `transactionIndex` include native SNN transactions earlier in the same block.
  - Typed transaction objects include `chainId`, `accessList` and the signed fee fields (`maxFeePerGas`, `maxPriorityFeePerGas`) where applicable.
- `tests/piece24-evm-read-api.test.js` (4 tests): block and transaction views by hash/number/index, fee history and priority fee, stable refusal codes, and fail-closed behavior outside EVM-enabled chains.
- Updated `tests/wallet-compat.test.js`, `tests/evm-receipts.test.js`, and `tests/evm-transaction-by-hash.test.js` for the new methods and `0x`-prefixed `blockHash`.

## New stable reason codes

- Block reads: `BAD_BLOCK_HASH`, `BAD_BLOCK_FULL`, `BAD_BLOCK_TAG`, `BLOCK_NOT_FOUND`, `INVALID_TX_INDEX`.
- Fee reads: `BAD_FEE_HISTORY_COUNT`, `BAD_FEE_HISTORY_BLOCK`, `BAD_FEE_HISTORY_PERCENTILE`, `FEE_HISTORY_RANGE_TOO_LARGE`, `BAD_MAX_PRIORITY_PARAMS`.
- Transaction/receipt hash: `BAD_TX_HASH`.
- EVM-disabled refusal: `EVM_DISABLED` in `error.data.reason`.

## Constraints kept

- No Genesis field, block format, consensus rule, state-root formula, fee value, or economics number changed.
- `transactionsRoot` in the RPC header remains the block's SNN Merkle root.
- EVM methods still require an explicitly enabled state-root version; default chains fail closed with `EVM_DISABLED`.
- No `eth_getProof`, tracing, historical `eth_call`, bridge, Mainnet activation, or signing enablement.
- `eth_getBlockByNumber` with `false` or no flag keeps the existing header shape.

## What remains (parts B, C, D)

- B: durable restart handling for queued/selected EVM contract transactions through the existing mempool store and lifecycle/settlement stores, with adversarial crash, stale-cache, replay, and reorg tests.
- C: a fixed deterministic two-node test comparing StateRoot, receipts, logsBloom, receiptsRoot, and transaction hashes with no timers or randomness.
- D: programmatic wallet-format checks and a compatibility table for address, RLP, typed transactions, ABI encoding, and JSON-RPC shapes, with plain browser-wallet limits.
- Existing limits stay: no state proofs, tracing, historical `eth_call`, Cancun opcodes, EVM state cache persistence, or SNN/EVM bridge.

## Owner approvals needed

- Approve enabling the extended EVM read API on the new Testnet in an operator release.
- Confirm the Shanghai-only hardfork schedule and the fixed zero priority-fee policy.
- Approve a public RPC deployment and real browser-wallet testing before claiming wallet compatibility.
- Any block-format change for `transactionsRoot` needs separate written approval.

## Regression risk

- Low for default chains: all methods stay behind the existing EVM state-root gate.
- On EVM-enabled chains, `eth_getBlockByNumber(..., true)` now returns objects instead of an error. `blockHash` in transaction/receipt/log views is now `0x`-prefixed, matching Ethereum JSON-RPC.
- EVM transaction indexes are offset by native SNN transactions in the same block. Blocks without native transactions keep their old indexes.
- Native SNN transaction records in full block views are marked `kind: "snn-native"`; they are not Ethereum-signed transactions.
