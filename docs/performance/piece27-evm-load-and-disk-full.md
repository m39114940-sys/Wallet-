# Piece 27: EVM load bounds and disk-full recovery

Date: 2027-01-01. Scope: Phase 5 performance and scaling, first part.

This document records the two gaps closed in Piece 27:

1. Sustained concurrent EVM RPC load with bounded memory and deterministic block ordering.
2. Disk-full / ENOSPC fail-closed behaviour and recovery after space returns.

The required CI test job stays lean. The EVM load measurement is a manual script and an optional
step in the existing benchmark job (`benchmark`, only for PR titles that contain `benchmark`).
The deterministic tests assert only internal counters and stable reason codes. They do not assert
elapsed time.

## Gap 1: sustained concurrent EVM load and deterministic ordering

Before this piece:

- `selectEvmTxs()` used EVM mempool insertion order. Two nodes that received the same
  cross-sender transactions in different orders could build different blocks.
- Async EVM admission (contract creation and contract calls) used an unbounded promise chain
  (`evmPendingSubmissions`). A large concurrent RPC burst could queue unbounded work.
- No existing benchmark or test drove concurrent `eth_sendRawTransaction` calls with block
  production. `scripts/bench-resources.mjs` strips EVM work and sends native `/tx` entries.

Changes:

- EVM block selection is now deterministic and fee-independent: entries sort by `nonce`
  (integer ascending), then by EVM entry id (`evmEntryId`, ascending). Per-sender nonce order is
  preserved. Concurrent arrival order cannot change block contents.
- Async EVM admission is bounded per node by `MAX_EVM_PENDING_SUBMISSIONS = 256`.
  Past the cap the node fails closed with the new stable reason code
  `EVM_ADMISSION_QUEUE_FULL`. The code is returned by `eth_sendRawTransaction` through the
  existing JSON-RPC rejection path (`TX_REJECTED` with `data.reason`).
- `node.status()` exposes `evmPendingSubmissions` and `evmPendingSubmissionsLimit`.

Documented ceilings:

| Bound | Value | Source |
|---|---:|---|
| EVM mempool entries | 5,000 (`MAX_MEMPOOL`) | `node/chain-node.js` |
| EVM mempool bytes | 8 MiB default (`maxMempoolBytes`, hard limit 64 MiB) | `node/chain-node.js` |
| Queued async EVM admissions | 256 | `MAX_EVM_PENDING_SUBMISSIONS` |
| EVM block gas | 30,000,000 gas (`TESTNET_GAS_POLICY.blockGasLimit`) | `evm/params.js` |

New reason code:

- `EVM_ADMISSION_QUEUE_FULL`: the ordered async EVM admission queue already holds 256 pending
  submissions. The submission is refused and is not added to the mempool. Retry later.

### Measured results

Tool: `node scripts/bench-evm-load.mjs` on the cloud VM (Linux, Node v24.22.1), in-process
`handleRpc`, one node, 4 senders, contract storage calls with 100,000 gas limit per call.

Burst phase (600 concurrent submissions):

| Metric | Measured |
|---|---:|
| Submitted | 600 |
| Accepted | 256 |
| Rejected with `EVM_ADMISSION_QUEUE_FULL` | 344 |
| Pending queue peak observed | 256 |
| Retained EVM mempool entries after admission | 256 |
| Admission elapsed | 3,363.93 ms |
| Blocks to drain | 1 |
| Drain elapsed | 2,340.35 ms |

Sustained phase (5 rounds, 200 concurrent admissions per round, then block production/commit):

| Round | Admitted | Admission ms | Admission TPS | Blocks | Block ms | Total ms |
|---|---:|---:|---:|---:|---:|---:|
| 1 | 200 | 2,516.20 | 79 | 1 | 2,543.87 | 5,060.08 |
| 2 | 200 | 2,620.15 | 76 | 1 | 3,039.82 | 5,659.97 |
| 3 | 200 | 2,386.82 | 84 | 1 | 2,401.35 | 4,788.17 |
| 4 | 200 | 2,106.09 | 95 | 1 | 1,760.12 | 3,866.22 |
| 5 | 200 | 2,245.00 | 89 | 1 | 3,148.38 | 5,393.38 |

Sustained totals: 1,000 admitted, 1,257 EVM transactions committed (including burst and deploy),
24.768 s end-to-end, 40 admitted TPS end-to-end. Observed peaks: 256 EVM mempool entries,
90,805 EVM mempool bytes (limit 8,388,608), 256 pending admissions (limit 256).
Process RSS was 188.79 MiB at start and 397.96 MiB at end (heap used 99.68 MiB at end).

The script checks the same bounds and exits non-zero if any bound is exceeded.

Deterministic tests (no elapsed-time assertions):

- `tests/piece27-evm-load-determinism.test.js`:
  - two fresh nodes receive the same two-sender transactions in reversed cross-sender order and
    select identical entries, identical `(nonce, entry id)` keys, and the same fixed-timestamp
    block hash;
  - 257 concurrent async admissions hit the 256 cap, exactly one is rejected with
    `EVM_ADMISSION_QUEUE_FULL`, mempool entry and byte bounds hold, and selected entries are in
    deterministic order.

### What is not measured (honest limits)

- No multi-region or real-internet network test. The benchmark calls `handleRpc` in-process.
- No external JSON-RPC HTTP/TLS client overhead.
- No validator consensus quorum voting; blocks are assembled and committed locally, with normal
  node persistence (fsync) included but not isolated.
- The numbers are from one cloud VM. They are not a capacity guarantee for other hardware.
- Contract calls use one small storage contract. Complex contract execution can cost more gas and
  wall time per transaction.

## Gap 2: disk-full / limited storage recovery

Before this piece, durable stores had write-failure tests and several ENOSPC paths were covered
individually. The missing coverage was a unified ENOSPC matrix using real Node filesystem
bindings, plus verification that each store recovers after space returns, including node
fail-stop followed by a clean restart.

The test `tests/piece27-disk-full-recovery.test.js` injects `ENOSPC` at the atomic rename boundary
through the real `node:fs` bindings. It checks that each store refuses the write with its stable
existing reason code, keeps the previous durable state, and accepts new writes after the fault is
cleared:

| Store / path | Stable reason code | Recovery check |
|---|---|---|
| Mempool store (`MempoolStore`) | `MEMPOOL_WRITE_FAILED` | Same store retry and reopen keep old then new entries |
| Transition log (`TxTransitionLog`) | `TX_LOG_WRITE_FAILED` | Old bytes survive; append and reopen succeed after clear |
| Settlement log (`TxSettlementLog`) | `SETTLEMENT_LOG_WRITE_FAILED` | Old bytes survive; append and reopen succeed after clear |
| Witness high-water (`WitnessHighWaterStore`) | `WITNESS_HIGHWATER_WRITE_FAILED` then `WITNESS_HIGHWATER_POISONED` | Failed instance stays closed; reopened store loads old mark and advances |
| Admission replay ledger | `ADMISSION_LEDGER_WRITE_FAILED` then `ADMISSION_LEDGER_POISONED` | Failed instance stays closed; reopened ledger loads old sequence and consumes |
| Signer evidence store | `EVIDENCE_STORE_WRITE_FAILED` | Old record survives; same store retries and appends after clear |
| Node (`ChainNode`) on `mempool.json` ENOSPC | `MEMPOOL_WRITE_FAILED`; node refuses further operations with `STORAGE_FAULT` | Restart after space returns is healthy, keeps the durable mempool entry, and accepts a new transaction |

No new production reason codes were added for disk-full behaviour. The codes above already exist
in the store code family and are reused unchanged.

### What is not measured (honest limits)

- Fault injection is deterministic at the rename boundary; it does not fill a real filesystem and
  does not test partial-write ENOSPC mid-buffer. Those cases are covered separately by existing
  store short-write and crash-window handling.
- No quota or container filesystem test on Windows. The node test runs on Linux in this piece.
- This is local storage only, not a distributed disk-full or multi-node recovery test.
- Disk-full during block-log append and chain commit has existing coverage in other tests; this
  piece does not add new measurements for it.

## Files

- `node/chain-node.js`: deterministic EVM selection, bounded async admission queue, status fields.
- `scripts/bench-evm-load.mjs`: manual EVM load benchmark.
- `.github/workflows/test.yml`: optional benchmark job step for the EVM load script.
- `tests/piece27-evm-load-determinism.test.js`: deterministic ordering and queue-cap tests.
- `tests/piece27-disk-full-recovery.test.js`: deterministic ENOSPC fail-closed and recovery tests.
