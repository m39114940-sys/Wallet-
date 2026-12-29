# Piece 23: EVM Phase 4 hardening (RPC contracts, receipts, recovery)

## What already existed on main (B36 and related work)

I audited `main` at `400ac26a` before writing code. Main already had most of the EVM execution layer:

- `evm/engine.js`, `evm/chain.js`, `evm/params.js`: pinned `@ethereumjs/evm` 10.1.3 on the `shanghai` hardfork, Chain ID 20261122 for the new Testnet.
- `evm/execute.js`: `applyEvmEntry` with Shanghai execution, intrinsic gas (calldata, access list, EIP-3860 creation base and word gas), strict sequential nonce, fee debit through `econ/fee-policy.js`, revert atomicity, deferred Shanghai `SELFDESTRUCT`, and initcode size cap.
- `evm/state.js` and `evm/state-manager.js`: EVM-only accounts with code and storage, Merkle Patricia Trie state root matching `MerkleStateManager`, and snapshot round-trip.
- `evm/typed-tx.js`: EIP-2930 and EIP-1559 plain transfers through RPC.
- `chain/core.js`: optional state-root Genesis (`stateRootV1` / `stateRootVersion: 2`); EVM entries in blocks are executed on chains with a state-root version; no EVM on default chains.
- `chain/receipts.js`: derived receipts with `status`, `gasUsed`, `cumulativeGasUsed`, `effectiveGasPrice`, `contractAddress`, `logs`, per-receipt `logsBloom`, `type`, and transaction/transaction-hash views.
- `node/chain-node.js`: EVM mempool, block assembly, receipt index, replay on restart, reorg rebuild.
- `tests/b36-evm-contracts.test.js` and `tests/b36-evm-chain-state-receipts.test.js`: deploy, call, revert, storage, logs, out-of-gas, `SELFDESTRUCT`, EIP-3860, MCPY rejection, MPT root, block receipts and replay.
- Existing docs: `docs/security/b36-evm-compat.md`, `docs/wallet-compatibility.md`, `docs/protocols/typed-transactions-v1.md`.

### Real gaps found

1. Contracts were not reachable through the node's public path: `eth_sendRawTransaction`, `decodeTypedTx`, and the mempool rejected contract creation, calldata, and typed contract transactions. Only block injection (`buildBlock` + `applyBlock`) could run contracts.
2. `eth_getCode` always returned `0x`.
3. `eth_call` and `eth_estimateGas` rejected contract calls, creation, and calldata.
4. `eth_getLogs` was not implemented.
5. `eth_getBlockByNumber` returned zero `logsBloom` and `receiptsRoot`; its `transactions` list omitted EVM transactions.
6. `validateGenesis` did not reject an EVM `0x` address in SNN `allocations`; it failed only later in `genesisState`.

## What was added

- `evm/execute.js`: `simulateEvmCall` runs a call or creation on a clone of the confirmed EVM state for `eth_call` and `eth_estimateGas`. It never changes state, nonce, or balance.
- `evm/typed-tx.js`: typed transactions may carry calldata and use `to: null` for creation; `data` is included in the block entry when non-empty. Shape checks in `chain/core.js` already allowed `data` and `to: null`.
- `node/jsonrpc.js`:
  - Legacy and typed raw contract creation/calls accepted by `eth_sendRawTransaction`.
  - `eth_getCode` returns the real code for `latest` and `pending`.
  - `eth_call` and `eth_estimateGas` simulate contract calls and creation; plain transfers keep the existing synchronous path. `eth_call` supports `pending`? No: it stays `latest` only; `eth_estimateGas` accepts `latest` or `pending`.
  - `eth_getLogs` reads logs from derived receipts. Filters: `fromBlock`, `toBlock`, `address` (1 to 10), `topics` (at most 4 positions, at most 10 options per position). Unknown fields are refused. Limit: 10,000 blocks and 1,000 logs per query.
  - Block header `logsBloom` is the OR of receipt blooms; `receiptsRoot` is the Ethereum MPT over RLP receipts (typed receipts use `type || rlp`); `transactions` includes derived EVM transaction hashes after SNN transaction ids.
  - `eth_sendRawTransaction` can return a Promise for contract entries; `handleRpc` returns a Promise only when a method is asynchronous. Batches that may execute a contract run sequentially.
- `node/chain-node.js`: `addEvmEntry` keeps the synchronous plain-transfer path and queues contract admissions in arrival order. Contract entries are validated and applied to the pending shadow state with `applyEvmEntry`, so nonces, balances, fees, and reorg rebuild use the same code as block execution.
- `chain/receipts.js`: `receiptsRootOf` (Ethereum receipt trie) and `logsBloomOfReceipts` (block bloom) reuse the trie builder exported from `evm/state.js` (`unhashedMptRoot`).
- `chain/core.js`: `validateGenesis` now rejects any SNN allocation that is not `snn1...` before Genesis. Valid Genesis configs are unchanged.
- `tests/piece23-evm-rpc-recovery.test.js`: 9 tests covering RPC deploy/call, code, storage, logs, receipts, `logsBloom`, `receiptsRoot` (checked against `@ethereumjs/mpt`), `eth_getLogs`, `eth_call`, `eth_estimateGas`, typed contract creation/call, CREATE2, revert, out-of-gas, cross-domain fail-closed, two-node contract determinism, restart replay, and reorg without double execution.
- Existing tests updated for the new accepted RPC contract surface: `tests/jsonrpc-call.test.js`, `tests/jsonrpc-estimate.test.js`, `tests/wallet-compat.test.js`.

## Stable reason codes added

JSON-RPC errors now carry `error.data.reason` for new refusals (existing responses keep their shape):

- Call parsing and simulation: `INVALID_HEX_QUANTITY`, `BAD_CALL_DATA`, `BAD_BLOCK_TAG`, `BAD_CALL_OBJECT`, `BAD_ACCESS_LIST`, `BAD_CALL_GAS`, `FROM_REQUIRED`, `INSUFFICIENT_BALANCE`, `EVM_REVERT`, `EVM_OUT_OF_GAS`, `EVM_EXECUTION_FAILED`, `EVM_SIMULATION_FAILED`, plus `EvmError` codes such as `GAS_TOO_LOW`, `INITCODE_TOO_LARGE`, `BAD_ADDRESS`.
- Raw transaction decoding: `BAD_GAS_PRICE`, `UNSIGNED_TX`, `UNPROTECTED_SIGNATURE`.
- Log filters: `BAD_FILTER`, `BAD_FILTER_FIELD`, `BAD_FILTER_BLOCK`, `FILTER_RANGE_TOO_LARGE`, `BAD_FILTER_ADDRESS`, `BAD_FILTER_TOPICS`, `BAD_FILTER_TOPIC`, `FILTER_RESULT_TOO_LARGE`.
- Mempool rejection preserves `ChainError` codes: `BAD_EVM_TX`, `MEMPOOL_FULL`, `MEMPOOL_BYTES_FULL`, `EVM_DISABLED`.

Removed codes: typed decoding no longer emits `NO_RECIPIENT` or `CALLDATA`; those transactions are now accepted.

## Constraints kept

- No Genesis field or default rule changed. `validateGenesis` now rejects invalid SNN allocation addresses; valid configs produce the same genesis hash and root.
- No consensus rule, block format, state-root formula, fee value, or economics number changed. `receiptsRoot` and `logsBloom` are derived for JSON-RPC only, never stored in blocks.
- EVM stays off on chains without a state-root version. Default main behaviour is unchanged.
- SNN and EVM account domains stay separate: no key conversion, no shared nonce, no balance bridge. Both sides fail closed on the other domain's address.
- No SNN/EVM bridge and no cross-chain bridge is added or enabled.
- No Mainnet activation and no signing enablement.
- No Cancun opcodes or EIP-6780: `MCOPY` still returns invalid opcode, and `SELFDESTRUCT` follows Shanghai.

## What remains

- Browser wallet tests (MetaMask, Trust Wallet, Binance Web3 Wallet) and real multi-process network tests with public RPC. They need a browser, wallet extensions, and deployed RPC.
- Real-device/multi-host validator determinism for contract blocks. The new test uses two nodes in one process, each with its own data directory and state.
- Methods still not implemented: `eth_getBlockByHash`, `eth_feeHistory`, `eth_maxPriorityFeePerGas`, state proofs (`eth_getProof`), tracing/debug, historical `eth_call` state, and full transaction objects in block views.
- `transactionsRoot` in the RPC header remains the block's SNN Merkle root (existing limitation); fixing it would need a block-format change. `stateRoot` is the chain's composite state root, not an Ethereum account trie root alone.
- No per-precompile test suite beyond what `@ethereumjs/evm` provides.
- No EVM state persistence other than replay from stored blocks; validators still rebuild state on restart.
- Independent security audit and owner approval for public Testnet use.

## Owner approvals needed

- Approve enabling the EVM RPC contract surface on the new Testnet chain in an operator release.
- Confirm the Shanghai-only hardfork schedule (all forks at block 0).
- Approve a public RPC deployment and real wallet compatibility testing before claiming wallet support.
- Any future bridge, Mainnet economics, or consensus change needs a separate written decision.

## Regression risk

- Low for default chains: EVM methods stay disabled without a state-root version, and the new EVM paths require an explicitly EVM-enabled Genesis.
- On EVM-enabled Testnet chains: `eth_sendRawTransaction` now accepts contract transactions and may answer asynchronously; callers must handle a Promise (the HTTP server already awaits). Existing plain-transfer calls stay synchronous.
- `validateGenesis` is slightly stricter: an invalid SNN allocation is now refused at validation instead of later in `genesisState`. Valid chains are unaffected.
- Block header fields `logsBloom`, `receiptsRoot`, and `transactions` change for JSON-RPC clients; no block bytes or hashes change.
