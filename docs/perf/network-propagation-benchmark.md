# Four-validator network propagation benchmark

## Run

```sh
node scripts/bench-network.mjs [blocks=10] [repeats=3] [outDir=docs/perf/network]
```

The benchmark creates a temporary four-validator Hybrid Testnet using the same real CLI,
TLS identities, peer trust, transaction signatures, gossip handlers, and consensus path
exercised by the integration suite. It submits each signed SNN transfer to validator 1
only. The other validators must receive it through peer gossip, commit the next block,
and report the same block hash.

The temporary data directory is removed after each run. The benchmark does not use
public endpoints, real funds, the production Genesis, or production consensus settings.
It is standalone and is not part of `npm test`.

## Measurements

- **Transaction submission:** HTTP/TLS round-trip for the initial `POST /tx`.
- **Transaction gossip:** time from submission until each remote validator reports a
  non-empty mempool.
- **Commit convergence:** time from submission until all four validators report the
  target committed height.
- **Agreement and inclusion:** verifies that all four validators return the same block hash
  and that the submitted transaction signature/nonce appears in the agreed block at every
  measured height.
- **Status polling overhead:** duration of the parallel status requests used for
  observation.

The JSON report contains median/minimum/maximum values, sample counts, machine metadata,
and per-validator commit convergence. A static Arabic HTML dashboard is also generated.

## Interpretation and limits

Commit convergence is an end-to-end measure: it includes consensus scheduling, the
configured easy proof-of-work workload, block propagation, and status-observation delay.
It is not a pure network throughput measurement. Mempool gossip timing is a separate
observable, but its values are bounded by the polling interval and local process
scheduling.

This local synthetic test does not represent public-internet latency, geographically
distributed validators, production hardware, production proof-of-work difficulty,
EVM execution, production disk load, or long-duration soak behavior. Do not use its
results alone to claim Mainnet capacity or to select a block-size limit.

The benchmark deliberately does not change consensus, Genesis, Testnet/Mainnet
configuration, fees, token economics, or block limits.
