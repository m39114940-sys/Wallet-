# B29 — Stress and Scale for SmartNode

## What was measured

`node/stress-scale.js` runs a graded cluster of real `HybridPeerTransport` instances in one process. Each node issues one mining job, submits its share, and the harness checks correctness and bounds. No test-only transport is used.

Sizes run by default in CI: 2, 10, 50. Size 100 runs only when `STRESS_FULL=1` is set.

## Measured numbers

Machine: Linux runner used for `npm test`, Node.js runtime from `npm test`.

| Size | TPS accepted | Block production latency (ms) | Heap peak (bytes) | Storage (bytes) | Shares accepted | Shares rejected | Mining messages | Flood attempts | Consensus | Recovery |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---|---|
| 2 | 100.89 | 7.074 | 9467224 | 1902 | 2 | 0 | 6 | 6 | yes | yes |
| 10 | 137.07 | 6.913 | 10471744 | 9510 | 10 | 0 | 22 | 6 | yes | yes |
| 50 | 236.34 | 4.049 | 12236976 | 47670 | 50 | 0 | 102 | 6 | yes | yes |
| 100 | 207.80 | 4.649 | 13402064 | 95370 | 100 | 0 | 202 | 6 | yes | yes |

## Limits asserted

- Peak heap must stay at or below 256 MiB.
- Storage on disk must stay at or below 64 MiB.
- Every node must end on the same chain head and the same derived state root.
- Every node must have the same reward ledger total.
- No double credits: unique credit keys equal accepted shares.
- Accepted set equals settled set.
- One restarted node recovers to the same head and keeps its ledger.
- The flood peer is refused by existing quota, size, unknown-field, duplicate-job, replay and backpressure paths.

## Adversarial load

The harness includes a flood peer that sends oversized messages, unknown fields, replayed shares, duplicate job ids, and an oversized envelope. It also includes a silent peer that reconnects and submits later. Honest nodes still reach consensus.

## CI scope

`npm test` runs sizes 2, 10 and 50. Size 100 runs only with `STRESS_FULL=1`. The harness script is `scripts/stress-scale.mjs`; use `--full` for all sizes.

## Honest gaps

- The run is in-process, not a localhost network cluster.
- State root is a deterministic digest of the accepted share set and ledger count, not a full chain state root.
- Real Android device adapters and a real device fleet are still not validated.
- 100-node timing above was measured on this machine, not on the GitHub Actions runner.
