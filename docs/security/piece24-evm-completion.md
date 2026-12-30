# Piece 24: EVM Phase 4 completion (parts A and B)

## Baseline and audit

Part A baseline: `main` at `e6581f7b` (Piece 23 merge, PR #696). Part A was merged as PR #700 (`4fdb6b63`).

Part B baseline: `main` at `5031e0af` after the B64 to B68 merges. I audited the files again before editing because B65/B67 changed JSON-RPC, P2P, storage and lifecycle code.

Already on `main` before Part A:

- `node/jsonrpc.js`: `eth_getBlockByNumber` header view with derived `logsBloom`, `receiptsRoot`, and EVM transaction hashes; `eth_getTransactionByHash`; `eth_getTransactionReceipt`; `eth_call`, `eth_estimateGas`, `eth_getCode`, `eth_getLogs`, and raw legacy/typed contract transactions.
- `chain/receipts.js`: derived receipts and `transactionsOfBlock`, including typed transaction objects.
- `chain/core.js`: optional base fee per block and the EVM state-root gate (`stateRootV1` / state-root version 2).
- `tests/piece23-evm-rpc-recovery.test.js`, `tests/evm-transaction-by-hash.test.js`, and `tests/evm-receipts.test.js`: contract RPC, receipt, transaction and recovery coverage.
- EVM mempool entries in `node/chain-node.js` were in-memory only; they were not included in the durable `mempool-store.js` snapshot.

Missing on `main` before Part A:

- `eth_getBlockByHash`.
- Full transaction objects in `eth_getBlockByNumber` (`true`) and transaction lookup by block hash/number and index.
- `eth_feeHistory` and `eth_maxPriorityFeePerGas`.
- Stable `error.data.reason` for the new parameter refusals and for `EVM_DISABLED`.
- `blockHash` in derived transaction/receipt/log views did not carry the `0x` prefix, and EVM transaction indexes ignored native SNN transactions earlier in the same block.

Already on `main` before Part B:

- `node/mempool-store.js`: bounded durable snapshot for queued/selected entries with one atomic file, an identity-bound high-water sidecar, count/byte caps, and stable `MEMPOOL_*` refusal codes. Before Part B it saved SNN entries only.
- `node/tx-transition-log.js` and `node/tx-settlement-log.js`: durable lifecycle and fee-settlement logs for native SNN transactions with high-water sidecars, startup reconciliation and sealed segments.
- `node/chain-node.js`: EVM legacy and typed (EIP-1559/2930) admission through `addEvmEntry`/`submitEvmTx`, the EVM shadow state, block selection, commit removal and reorg rebuild. EVM entries did not use SNN fee holds or the SNN lifecycle log. After admission they lived only in `this.evmMempool`; `#persistMempool()` wrote only `this.mempool`.
- Startup `initializeTxLifecycle()` normalized every durable mempool record as an SNN transaction, so an EVM record could not be recovered from the snapshot.

Missing on `main` before Part B:

- EVM contract and transfer entries were lost on graceful stop or hard crash before a block commit.
- An admission could return `accepted` without a durable write.
- A crash after chain persistence and before mempool persistence left a committed EVM entry in the old snapshot; startup had no EVM recovery rule to drop it.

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

## Added in part B

- `node/mempool-store.js`:
  - Added `assertCapacity(entries)`. It checks the existing count and byte caps without writing or mutating state, so admission can refuse a full store before changing a pending pool.
- `node/chain-node.js`:
  - EVM mempool entries now use the existing `MempoolStore` snapshot (`mempool.json` and its high-water sidecar) as tagged records `{ kind: "evm-entry", entry }`. SNN transaction records keep their old shape, so old snapshots still load unchanged. There is no second mempool, store or lifecycle.
  - Admission of a plain transfer or contract transaction (legacy, EIP-1559 and EIP-2930) writes the combined SNN/EVM snapshot before it returns `accepted` or gossips. A write failure stops the node through the existing fail-stop path, returns the stable store code, and removes the unaccepted in-memory entry.
  - Startup separates SNN and EVM records, validates every EVM record shape, and rebuilds the EVM shadow state in stored order against the replayed confirmed chain. Valid pending entries return to `evmMempool`. Entries already committed or invalidated by a newer block (`NONCE_TOO_LOW`, `NONCE_TOO_HIGH`, `INSUFFICIENT_BALANCE`) are dropped and the cleaned snapshot is written. Corrupt records, bad signatures and chain mismatches fail startup with `MEMPOOL_CORRUPT`.
  - Commit, chain adoption and mempool pruning persist the combined snapshot with the same code path. If a crash leaves a committed EVM entry in the durable snapshot, the next startup drops it instead of re-executing it.
  - Replay after settlement is refused by the confirmed EVM nonce and returns `BAD_EVM_TX`. A reorg that drops a contract block removes its receipt and state; the dropped transaction can be submitted again once while its nonce is valid again, and it is not re-executed automatically.
  - EVM entries still have no SNN fee hold or settlement-log record. Their settlement point is the canonical committed block and receipt; no fee or lifecycle rule was added.
- `tests/piece24-evm-durability.test.js` (6 tests):
  - Legacy, EIP-1559 and EIP-2930 contract creation survive a hard-crash file snapshot and a graceful restart, then execute once with matching receipts and code.
  - A crash after chain persistence and before mempool persistence drops the stale committed EVM call, keeps a still-valid later pending call, and rebuilds the shadow state.
  - A restart after a reorg that drops the contract block shows no old receipt or state, does not re-execute the old transaction, and accepts one valid resubmission that survives restart.
  - Truncated `mempool.json` gives `MEMPOOL_CORRUPT_JSON`, a corrupt sidecar gives `MEMPOOL_SIDECAR_CORRUPT`, a corrupt EVM record gives `MEMPOOL_CORRUPT`, and a rolled-back snapshot gives `MEMPOOL_ROLLBACK`.
  - A disk-full/write failure during contract admission gives `MEMPOOL_WRITE_FAILED` in `error.data.reason`, stops the node, leaves no pending entry in memory or after restart, and does not accept the transaction.
  - SNN and EVM entries share the existing snapshot and its configured caps; no limit is widened.

## New stable reason codes

- Part A block reads: `BAD_BLOCK_HASH`, `BAD_BLOCK_FULL`, `BAD_BLOCK_TAG`, `BLOCK_NOT_FOUND`, `INVALID_TX_INDEX`.
- Part A fee reads: `BAD_FEE_HISTORY_COUNT`, `BAD_FEE_HISTORY_BLOCK`, `BAD_FEE_HISTORY_PERCENTILE`, `FEE_HISTORY_RANGE_TOO_LARGE`, `BAD_MAX_PRIORITY_PARAMS`.
- Part A transaction/receipt hash: `BAD_TX_HASH`.
- Part A EVM-disabled refusal: `EVM_DISABLED` in `error.data.reason`.
- Part B adds no new reason codes. It reuses the existing durable-store codes: `MEMPOOL_WRITE_FAILED`, `MEMPOOL_SIDECAR_WRITE_FAILED`, `MEMPOOL_FULL`, `MEMPOOL_BYTES_FULL`, `MEMPOOL_CORRUPT`, `MEMPOOL_CORRUPT_JSON`, `MEMPOOL_ROLLBACK`, `MEMPOOL_HASH_MISMATCH`, `MEMPOOL_SIDECAR_MISSING`, `MEMPOOL_SIDECAR_CORRUPT`, `MEMPOOL_IDENTITY_MISMATCH`, and `MEMPOOL_STATE_MISSING`.

## Constraints kept

- No Genesis field, block format, consensus rule, state-root formula, fee value, or economics number changed.
- `transactionsRoot` in the RPC header remains the block's SNN Merkle root.
- EVM methods still require an explicitly enabled state-root version; default chains fail closed with `EVM_DISABLED`.
- No `eth_getProof`, tracing, historical `eth_call`, bridge, Mainnet activation, or signing enablement.
- `eth_getBlockByNumber` with `false` or no flag keeps the existing header shape.
- Part B keeps the existing `MAX_MEMPOOL = 5000` and `maxMempoolBytes = 8 MiB` defaults and the existing `MempoolStore` count/byte caps. SNN and EVM records share that one durable snapshot cap; no production limit is raised.
- No second mempool, store or parallel lifecycle was added.

## What remains (parts C, D)

- C: a fixed deterministic two-node test comparing StateRoot, receipts, logsBloom, receiptsRoot, and transaction hashes with no timers or randomness.
- D: programmatic wallet-format checks and a compatibility table for address, RLP, typed transactions, ABI encoding, and JSON-RPC shapes, with plain browser-wallet limits.
- Existing limits stay: no state proofs, tracing, historical `eth_call`, Cancun opcodes, EVM state cache persistence, or SNN/EVM bridge.

## Owner approvals needed

- Approve enabling the extended EVM read API on the new Testnet in an operator release.
- Confirm the Shanghai-only hardfork schedule and the fixed zero priority-fee policy.
- Approve a public RPC deployment and real browser-wallet testing before claiming wallet compatibility.
- Any block-format change for `transactionsRoot` needs separate written approval.
- No owner approval is needed for Part B itself beyond the existing EVM state-root gate: the change stays inside it and adds no new chain rule or default.

## Regression risk

- Low for default chains: all methods stay behind the existing EVM state-root gate, and default chains write the same SNN-only snapshot as before.
- On EVM-enabled chains, `eth_getBlockByNumber(..., true)` now returns objects instead of an error. `blockHash` in transaction/receipt/log views is now `0x`-prefixed, matching Ethereum JSON-RPC.
- EVM transaction indexes are offset by native SNN transactions in the same block. Blocks without native transactions keep their old indexes.
- Native SNN transaction records in full block views are marked `kind: "snn-native"`; they are not Ethereum-signed transactions.
- On EVM-enabled chains, accepting a pending entry now performs one extra atomic snapshot write before the RPC answer. A write failure stops the node instead of returning an unpersisted acceptance.
- Startup recovery may execute pending contract entries against the shadow EVM state only; it never commits a block or changes confirmed state.
