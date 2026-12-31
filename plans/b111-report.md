# B111 Report

## Summary
- Stabilized B110 restart test by making the block progression deterministic (primer block).
- Added configurable snn_miningMetrics rate limit and P2P rate-limit tests with 429 coverage.

## Files reviewed
- node/chain-node.js (rate limit wiring already present; no change)
- node/jsonrpc.js (configurable mining metrics limit)
- tests/integration/b110-reward-split.test.js (restart scenario)
- tests/security/b111-rate-limits.test.js (new)

## Test numbers
- B110: 3/3 pass
- B111 rate limits: 2/2 pass
- B91: 8/8 pass

## Not checked
- Windows CI, real devices, Mainnet, reorg beyond restart.
