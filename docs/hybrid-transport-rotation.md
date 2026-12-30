# Hybrid Transport Rotation (B101)

## Real P2P path
- `node/chain-node.js` `/submit-share` requires a sealed hybrid packet and opens it with `HybridPeerTransport.open`. Plaintext is rejected with `SHARE_UNSEALED`.
- Hybrid handshake stores peer keys, rejects unknown suite/version/downgrade.

## Key rotation
- `rotateKeys` moves current key to previous with a short window. In-flight shares sealed before rotation still open using previous secrets.
- Replay window is bound to key + nonce via submission store and reward ledger.
- State persists to disk and survives restart.

## Metrics
- Counters: handshakes, keyRotations, decryptedPayloads, decryptedJobs, decryptedShares, rejectedPlaintext, rejectedDowngrade, rejectedVersion, sessionDrops, memoryPressure, oldKeysCleaned. No keys or identities are logged.

## Resource limits
- `maxSessionBytes` caps memory per session; `maxPreviousKeys` caps retained old keys; `backoffMs` defines backoff on session drop; `cleanupOldKeys()` removes expired keys.

## Owner decisions
- Production values for rotation window, memory caps, and default hybrid signatures remain owner decisions; recorded in `plans/b101-report.md`.