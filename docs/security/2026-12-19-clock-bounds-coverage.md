# Consensus clock bounds: coverage record (2026-12-19)

**Status: tests only. No consensus rule, parameter or Genesis field changed.**
**Update 2026-12-22:** round-bound cases (`MAX_ROUND_AHEAD`) were added to the same test file.

## What was uncovered

The batch review of 2026-12-19 recorded item 9 (timestamp and round bounds) as implemented but with non-exhaustive coverage: clock skew, wall-clock rollback and multi-device drift had no automated evidence. The rule itself is one comparison in the proposal path:

```
block.timestamp <= Date.now() + MAX_CLOCK_DRIFT_MS   (MAX_CLOCK_DRIFT_MS = 15 000)
```

It runs both when a validator assembles its own proposal and when it receives one, before any signature is created.

## What these tests now pin

`tests/consensus-clock-bounds.test.js` drives the engine with a controlled wall clock and asserts:

1. A block stamped beyond the drift window is refused with `BAD_TIMESTAMP` and nothing is signed or gossiped.
2. A block inside the drift window is proposed and gossiped exactly once.
3. Two nodes whose clocks differ by more than the drift window reach opposite verdicts on the same block: the fast node accepts it, the node on the correct time refuses it.
4. After a wall-clock rollback, the same node refuses a stamp it accepted while its clock was fast, and signs nothing further.
5. A vote more than `MAX_ROUND_AHEAD` (100) rounds ahead is refused with `BAD_VOTE` and is not stored; a vote at exactly the boundary passes the bound and is accepted.
6. A proposal more than `MAX_ROUND_AHEAD` rounds ahead is refused with `BAD_PROPOSAL` before proposer or signature checks; at exactly the boundary the round check passes and the next check (`BAD_PROPOSER`) is reached.

Case 3 is the documented consequence, not a defect fix: the drift window is a per-node bound, so it cannot make clocks agree. It bounds how far ahead of its own clock a node will accept.

## What remains open

- Sustained multi-node drift over a long run, and behaviour under NTP step adjustments, are not simulated. The bounded tests above use a single controlled clock change per case.
- Round bounds (`MAX_ROUND_AHEAD`) are unchanged and now covered at the +100/+101 boundary. This is a relative admission window, not a lifetime cap; sustained multi-round stress remains part of soak testing.
- Timestamp units: block stamps and the drift bound are both milliseconds in this implementation, while Genesis carries a seconds value. A production deployment must confirm one unit across assembly, validation and tooling before activation.

These remain gates for Testnet soak testing, not for the automated suite.
