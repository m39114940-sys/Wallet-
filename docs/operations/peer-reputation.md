# Peer reputation and automatic bans

The peer reputation ledger gives every peer a bounded, time-decaying score. Offences add fixed penalty points. Score thresholds raise a warning, a temporary ban and a permanent hard ban. The node checks the ban list before rate limits, queues or any other request work.

## Offence catalogue

| Code | Default points |
| --- | --- |
| `MALFORMED_MESSAGE` | 5 |
| `INVALID_SIGNATURE` | 15 |
| `REPLAYED_MESSAGE` | 10 |
| `RATE_LIMIT_EXCEEDED` | 2 |
| `OVERSIZE_MESSAGE` | 10 |
| `STALE_TRANSACTION_FLOOD` | 10 |
| `DOUBLE_SIGNED_VOTE` | 50 |
| `INVALID_BLOCK_HEADER` | 20 |
| `SYBIL_ADMISSION_FAILURE` | 20 |

Every weight is a positive integer and is validated when the module loads.

## Score, decay and thresholds

- Score is capped at `maxScore` (default 1000).
- Score halves every `halfLifeMs` (default 24 hours). Decay uses the injected clock, never `Date.now()` inside the ledger logic.
- Score of 20 or more raises a warning (`warnThreshold`).
- Score of 50 or more gives a temporary ban for 1 hour (`tempBanThreshold`, `tempBanMs`).
- Score of 100 or more gives a permanent hard ban (`hardBanThreshold`) until an operator unbans the peer.
- `isBanned(peerId, now)` and `banInfo(peerId, now)` report the active ban and its expiry.

## Bounded state

The ledger tracks at most `maxTrackedPeers` peers (default 4096). When full, it evicts the entry with the lowest effective score; on a tie it evicts the oldest entry, then the lexically smallest peer id. Invalid peer ids or offence codes are rejected with stable codes and never throw raw errors. `prune(now)` clears expired temporary bans and removes decayed entries below `pruneBelow`.

## Persistence

`node/peer-reputation.js` stores the ledger as one atomic JSON file through `node/atomic-store-file.js`. The document has schema `snn-peer-reputation-v1` and version 1. It stores only peer id, offence counts, score, ban state and timestamps. Message bodies and peer addresses are never stored.

`node/chain-node.js` loads `peer-reputation.json` in the data directory during startup under the storage lock, refuses a corrupt, unsafe or wrong-version file with `PEER_REPUTATION_STORE_CORRUPT` (or the matching store error code) and releases the lock, and saves the ledger during shutdown.

## Ingress wiring

- `P2PDDoSGuard` accepts a `reputation` ledger. Oversize and rate-limit violations record `OVERSIZE_MESSAGE` and `RATE_LIMIT_EXCEEDED`. A banned peer is refused with error code `PEER_BANNED` before size or rate checks.
- The HTTP ingress in `node/chain-node.js` checks the ban list first and returns HTTP 403 with code `PEER_BANNED`. It records mapped offences from rejection responses for rate limits, oversized bodies, malformed input, replays and invalid signatures.
- `status()` and `p2pStats()` expose reputation stats and a ban list with short hashed peer ids. Metrics `snn_peer_reputation_tracked`, `snn_peer_reputation_warned`, `snn_peer_reputation_banned` and `snn_peer_reputation_offenses_total` carry counts only. No socket address is published.

## Operator tooling

Inspect the store:

```bash
node scripts/peer-reputation.mjs --store ./data/peer-reputation.json
node scripts/peer-reputation.mjs --store ./data/peer-reputation.json --json
```

Remove a ban or tracked peer entry:

```bash
node scripts/peer-reputation.mjs --store ./data/peer-reputation.json --unban <peerId>
```

Exit codes: 0 ok, 1 store or peer error (for example a corrupt store or an unknown peer), 2 bad arguments. `--now <ms>` fixes the clock for inspection and tests.

## Limits

- Reputation is local to one node. It is not shared between nodes and does not replace consensus, signatures or PoW.
- A peer that changes identity gets a new score. Peer ids must be stable identities such as a public key or TLS fingerprint for a ban to persist.
- A permanent hard ban requires an operator action to clear.
