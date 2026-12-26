# B19: Unified Fee Model

One fee model is used by every path. The single source of truth is
`econ/fee-model.js`, which re-exports and wraps `econ/fees-v11.js`.

## Where the hold is taken and settled (Piece 18)

- Hold taken in `node/chain-node.js` `submitTx()` via `#feeHoldAmount()` and
  `applyUserTx()`. The hold is the admission/send fee plus the worst-case
  execution fee from the declared `gasLimit` (read from the raw signed
  envelope, because normalisation strips it). The hold record keeps
  `admissionFee` and `executionFee` as separate amounts.
- Recorded atomically in `fee-holds.json` with `node/atomic-store-file.js`.
- Settled in `node/chain-node.js` through one path:
  - `commitBlock` -> outcome `Committed`: admission fee actually debited by the
    block (`feeOf`), plus real execution cost. SNN consensus currently debits
    only the admission fee, so real execution cost is zero and the execution
    hold is refunded.
  - `pruneMempool` / startup reconciliation -> outcome `Expired`: admission fee
    only, execution cost zero, rest refunded.
  - `cancelTx` -> outcome `Cancelled`: admission fee only, execution cost zero,
    rest refunded.
  - `failTxExecution` -> outcome `ExecutionFailed`: admission fee plus the real
    `actualExecutionFee` supplied by the execution path, never the estimate;
    excess refunded.
  - `failTxNetwork` -> outcome `NetworkFailure`: the whole hold is refunded.
- A second debit or settlement for the same transaction or hold is refused
  with `FEE_DOUBLE_DEBIT`, including after restart. `FeeModel.charge`,
  `refund`, `release` and `settle` all share this rule.

## Durable settlement log

- File `tx-settlements.json` plus `tx-settlements.json.highwater.json` in the
  node data directory, identity-bound to `chainId|genesisHash`.
- Written with `atomicWriteFile` and `atomicWriteHighWater`. Each record has
  one terminal outcome, `held`, separate `admissionFee`/`executionFee`,
  separate `admissionReason`/`executionReason`, `charged`, `refunded`,
  `reason`, height/block hash and time.
- Every terminal transaction with a hold gets one record. A rejected
  admission with no hold gets a zero-amount record.
- On restart the log is verified and reconciled with the transition log, fee
  holds and replayed chain. If a crash left a settled hold without a log
  entry, startup derives the entry from chain/lifecycle truth and appends it.
  A corrupt or rolled-back log refuses startup with `SETTLEMENT_LOG_*`; a log
  that contradicts the committed chain refuses with
  `SETTLEMENT_LOG_CHAIN_MISMATCH`.
- Runtime settlement write failure is fail-stop (`storageFault`, node stops).

## No double reward

The same executed work can never pay validators, treasury or burn twice,
across restart, re-execution, retry or duplicate block import. Settlement
uses `SettlementDedup` keyed by block/execution id.

## Validator selection

Validator selection is deterministic from chain state and a seed. It is
stable for the same height and seed and cannot be biased by a peer.
Distribution over many heights shows no systematic bias.

## Conservation invariant

For every block: holds released + fees spent + rewards distributed + burn +
treasury equals what the sender was debited, and the ledger total is
unchanged except burn.

## Approved numbers unchanged

100 SNN/block, halving 300,000 blocks, 60M budget, 100M cap,
0.001 SNN send fee, execution cost, 90/5/5 split.

No fee ratio or economic parameter is changed in Piece 18. The remaining
execution-cost charging in consensus and owner approval of the fee ratios are
follow-up items for owner approval.
