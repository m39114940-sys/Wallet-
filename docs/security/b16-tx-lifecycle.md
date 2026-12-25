# B16 — Transaction Lifecycle

## State table

| From | To | Who calls |
|---|---|---|
| (new) | Received | `receive()` / send path |
| Received | Validated | `validate()` |
| Received | Rejected | `reject()` |
| Validated | Accepted | `accept()` |
| Validated | Rejected | `reject()` |
| Accepted | Pending | `pend()` |
| Pending | Executing | `execute()` |
| Executing | Executed | `execute()` (success) |
| Executing | Failed | `execute()` (failure) |
| Executed | Settled | `settle()` |
| Failed | Settled | `settle()` |
| Rejected | Settled | `settle()` |

Every change goes through `transition()`. An invalid change throws
`TX_LIFECYCLE_INVALID_TRANSITION`.

## Identity

`txIdOf(tx)` derives a deterministic id from the signed transaction. A second
submission with the same id is a no-op that returns the existing record.

## Receipt

`#makeReceipt` records `txId`, final state, fees deducted, refunded, and block.
Replaying the same id or receipt returns the existing receipt.

## Persistence

Records are stored in a WAL-style JSON file (`path` / `dataDir`). Restart
reloads them. A transaction left in `Executing` can be resumed by calling
`execute()` again.

## Invariants

- fees deducted exactly once (`feesDeducted >= 0`);
- receipt exists iff the tx is `Executed`, `Failed`-and-charged, or `Settled`.

## What was deliberately left out

- No change to economy v1.1 fee terms.
- No Mainnet/Genesis change.
- No new external dependency.
