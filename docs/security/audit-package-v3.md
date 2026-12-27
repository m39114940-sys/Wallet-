# Audit Package v3

## Threat model
- Network partitions, loss, delay, DDoS.
- Malicious peers, forged shares, stale jobs.
- Storage faults, crash recovery.

## Surfaces and tests
- Consensus: tests/b38-*, tests/long-outage-load.test.js
- Mining: tests/b40-*, tests/b41-mining-resistance.test.js
- Hybrid crypto: tests/hybrid-*.test.js
- Economics: tests/b12-*, tests/b41-economics-integration.test.js

## Proof commands
- `git rev-parse HEAD`
- `npm test`
- `npm audit --omit=dev`

## Known remaining gaps
- Hybrid signing disabled.
- Mainnet unauthorized.
- No external audit of ML-KEM implementation.

## Out of scope
- Mainnet launch.
- Genesis/economics/consensus/fee changes.
EOF