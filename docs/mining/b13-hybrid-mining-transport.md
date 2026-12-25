# B13 — Hybrid Mining Transport

Hybrid-encrypted peer and mining transport built on the X25519 + ML-KEM-768 envelope.

## Scope

- `node/hybrid-message-channel.js`: seal/open channel messages, suite id `HYBRID_CHANNEL_SUITE`, version `HYBRID_CHANNEL_VERSION`, no plaintext fallback.
- `node/hybrid-mining-transport.js`: handshake with key rotation, downgrade/unknown-suite rejection, size/rate/concurrency limits, counters, mining job protocol (request job, submit share, replay protection, lease expiry).
- Limits: `maxEnvelopeBytes`, per-peer token bucket rate limit, max concurrent jobs per miner.
- Counters: rejectedSuite, replayedShare, expiredLease, oversizedEnvelope, rateLimited, downgradeRejected, unknownSuite.

## Tests

- `tests/hybrid-message-channel.test.js`
- `tests/hybrid-mining-transport.test.js`

No Mainnet, no Genesis change, no v1.1 number changes.

## Wiring into ChainNode (B14)

- `ChainNode` accepts `hybridTransport: { enabled, localKeys, localSecret }`.
- Peer messages travel over `/hybrid` with handshake on peer connect.
- Plaintext peer paths are gated when hybrid is enabled.
- Transport counters are exposed in `status()` and metrics.
