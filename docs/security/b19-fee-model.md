# B19: Unified Fee Model

One fee model is used by every path. The single source of truth is
`econ/fee-model.js`, which re-exports and wraps `econ/fees-v11.js`.

## Where the hold is taken and settled

- Hold taken in `node/chain-node.js` `submitTx()` via `#feeHoldAmount()` and `applyUserTx()` (amount = send fee + worst-case execution cost). Recorded in `fee-holds.json` through `#persistFeeHolds()` and in `LegacyTxLifecycle.trackAccepted()`.
- Settles in `node/chain-node.js` `commitBlock` path: included transactions become `spent`; dropped pending transactions become `released`.
- Reconciled on restart in `node/chain-node.js` `#reconcileFeeHolds()` after `syncReceiptIndex()`, using committed `snnTransactions`.

## Settlement formula

- `charged = send fee at admission + executionFeeFor(actual units consumed)`
- `released = hold amount - charged`
- Success: charged as above, excess released.
- Failed execution: charged = send fee + actual units burned, excess released.
- Dropped or expired pending tx: charged = 0, everything released.
- A hold never uses `charged = amount` as a shortcut.

## Holds and refunds

- On submission the sender's balance is held for the maximum possible cost:
  send fee plus worst-case execution fee.
- A transaction that is never executed pays only the send fee; the rest of
  the hold is released.
- A transaction that fails execution pays the send fee plus the execution
  actually consumed; the excess hold is released.
- Nothing is charged twice for the same stage. The hold always ends at
  exactly zero (released or spent), including after restart.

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
