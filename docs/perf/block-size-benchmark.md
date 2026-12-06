# Certified SNN block serialized-size benchmark

## Run

```sh
node scripts/bench-block-size.mjs [repeats=3] [outDir=docs/perf/block-size]
```

The standalone benchmark creates a temporary four-validator Testnet and builds native
SNN transfer blocks at several transaction counts (1, 10, 25, 50, 100, and 250).
Every transfer has a real Ed25519 signature and sequential sender nonce. Every block
carries three real validator signatures, representing a 3-of-4 quorum certificate.
Each candidate is passed through `applyCommitted` before its size is recorded.

## Measured size

The primary measurement is the UTF-8 byte length of
`JSON.stringify(certifiedBlock)`. This is the JSON request-body representation used
before HTTP/TLS framing. The report also separates the sum of serialized transaction
objects from block/certificate overhead and reports bytes per transaction.

The script writes JSON results and a static Arabic HTML dashboard. It is standalone
and is not part of `npm test`.

## Limits

This measures native SNN transfer blocks only. It excludes HTTP headers, TLS record
overhead, compression, EVM payloads, and production network behavior. Results depend
on the software and runtime version. They are not a Mainnet capacity claim and must
not be used alone to approve a 2 MB block limit. A safe limit also requires validation,
network propagation, memory/DoS, storage, and sustained-load testing.

The benchmark does not modify consensus, Genesis, Testnet/Mainnet configuration,
fees, token economics, or block-size settings.
