# B16 — Transaction Lifecycle (updated by Piece 17)

## One state machine

Piece 17 (roadmap 2.1) replaces the earlier B16 state names with one explicit
state machine used by the live node and by the transaction API:

| From | To | Condition |
|---|---|---|
| (new) | Received | `receive()` records the signed transaction id |
| Received | Validated | shape, chain id, signature and sender checks passed |
| Received | Rejected | validation failed with a stable reason code |
| Validated | Queued | accepted into the mempool shadow state |
| Queued | Selected | selected for a candidate block |
| Selected | Executing | candidate execution / commit began |
| Executing | Committed | block committed and the transaction is in its transaction list |
| Received / Validated / Queued / Selected / Executing | Rejected | execution, validation or queue check refused it |
| Received / Validated / Queued / Selected / Executing | Expired | expired, pruned, or absent from the restored committed chain |
| Received / Validated / Queued / Selected | Cancelled | sender or node cancelled it |

Terminal states are `Committed`, `Rejected`, `Expired` and `Cancelled`. They can
never leave, and a replayed or late message cannot move a transaction back.
Every change goes through `transition()` in `node/tx-lifecycle.js`. An invalid
change throws `TX_TRANSITION_ILLEGAL`; a change from a terminal state throws
`TX_TRANSITION_TERMINAL`. Transitions absent from the table always fail closed.

## Identity and durable log

`txIdOf(tx)` derives a deterministic id from the signed transaction. A second
submission with the same id is a no-op that returns the existing record.

The live node records every transition in `tx-transitions.json` with an
identity-bound high-water sidecar (`tx-transitions.json.highwater.json`), written
through the Piece 16 atomic store helper (`node/atomic-store-file.js`). Restart
reconciles the log with the replayed chain: committed chain transactions become
`Committed`, non-terminal entries absent from the chain become `Expired` with
`TX_RECOVERY_NOT_COMMITTED`, and a terminal conflict fails startup with
`TX_LOG_CHAIN_MISMATCH`.

## Ledger invariants (Piece 17)

- One debit has one matching credit in the same applied record set.
- Touched-account supply is unchanged except explicit fee, reward, mint or burn entries.
- A nonce is used once; a reused nonce is refused with `NONCE_ALREADY_USED`, including after restart.
- A transaction applied by the block path must be in the committed block's transaction list (`TX_NOT_IN_COMMITTED_BLOCK`).
- Batch checks emit `LEDGER_SUPPLY_INVARIANT` or `LEDGER_NONCE_INVARIANT`.

## What was deliberately left out

- No change to economy v1.1 fee terms.
- No Mainnet/Genesis change.
- No new external dependency.
