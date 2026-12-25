# B14 — Hybrid Transport Wiring

Wires `node/hybrid-peer-transport.js` into `ChainNode` for peer and mining messages.

## Scope

- `ChainNode` option `hybridTransport: { enabled, localKeys, localSecret }`.
- Handshake occurs in `connectPeer`; peer keys are stored in the transport.
- Peer messages (`/block`, `/tx`, `/evm-tx`, `/consensus`, `/evidence`) travel over the sealed `/hybrid` channel when the transport is enabled; plaintext paths return `HYBRID_PLAINTEXT_DISABLED`.
- Tampered or wrong-suite envelopes are rejected at `/hybrid` and counted by the transport.
- Mining job request/share use the transport counters; replay, lease expiry, concurrency and wrong-key shares are enforced at this layer.
- Transport counters are exposed in `status()` and `nodeMetrics()`.

## Files

- `node/chain-node.js`
- `node/hybrid-mining-transport.js`
- `node/metrics.js`
- `tests/hybrid-mining-transport.test.js`

No Mainnet, no Genesis change, no v1.1 number changes.
