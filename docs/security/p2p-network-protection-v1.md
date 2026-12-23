# P2P network protection — Stage 2 (inventory and primitives)

## Status

Candidate implementation on a review branch. Admission is still mandatory only on
`POST /hello`. This document adds the inventory of all other network entry
points and the reusable primitives (size limits, rate limits, replay ledger,
protocol version policy, peer identity gate, Sybil guard, stale-tx guard) that
those paths can adopt. No production activation, no Genesis/consensus/economics
change, no V1 change.

## Network path inventory

See `node/p2p-network-paths.js` (`P2P_NETWORK_PATHS`). Every route family is
listed with its admission/size/timeout/rate/replay coverage. Unprotected paths
are reported by `unprotectedNetworkPaths()`.

## Primitives

- `node/p2p-message-limits.js` — reject large messages before allocation
  (`P2P_MESSAGE_TOO_LARGE`).
- `node/p2p-rate-limits.js` — per-peer/per-message-type rate limiter and
  timeout budget (`P2P_TIMEOUT_EXCEEDED`).
- `node/p2p-replay-ledger.js` — durable nonce/sequence replay prevention
  (`P2P_REPLAY_DETECTED`).
- `node/p2p-protocol-version.js` — no silent downgrade
  (`P2P_PROTOCOL_DOWNGRADE_REJECTED`).
- `node/p2p-peer-identity.js` — TLS 1.3 + mTLS gate, disabled by default
  (`P2P_PEER_IDENTITY_GATE_DISABLED`).
- `node/p2p-sybil-guard.js` — per-IP/subnet/global limits and admission budget
  (`P2P_SYBIL_*`, `P2P_ADMISSION_*`).
- `node/p2p-stale-tx.js` — reject stale transactions after round/block change
  (`P2P_STALE_TRANSACTION_REJECTED`).

## Protocol version policy

The peer must advertise a supported version. Older or unknown versions are
rejected explicitly. No silent fallback. No Genesis change.

## Peer identity

TLS 1.3 and mTLS are used where the infrastructure supports them (node/
supervisor paths). Where not available, the gate stays disabled by default and
documented, not half-enabled.

## Sybil and spam

Per-address and per-network limits. Admission charge must not exceed consensus
or mempool budgets (`AdmissionBudget`).

## Tests

New tests: `tests/p2p-network-paths.test.js`, `tests/p2p-protocol-version.test.js`,
`tests/p2p-message-limits.test.js`, `tests/p2p-rate-limits.test.js`,
`tests/p2p-sybil-guard.test.js`, `tests/p2p-peer-identity.test.js`,
`tests/p2p-stale-tx.test.js`, `tests/p2p-replay-ledger.test.js`. All pass.

## Enablement

No route beyond `POST /hello` becomes mandatory here. Production activation
requires independent review and owner decision.
## Stage 3 (2026-12-22)

Per-path protection policy now covers every network entry point. The
inventory in `node/p2p-network-paths.js` marks `admission: true` on
`/blocks`, `/rpc`, `/tx`, `/evm-tx`, `/block`, `/consensus`, `/evidence`,
and `/sync` (in addition to `/hello` and `/admission/challenge`). The
unified policy lives in `node/p2p-path-protection.js` and applies
size/timeout/rate/replay/sybil/version/identity/stale-transaction checks
based on each path's policy. Admission on `POST /hello` remains the only
mandatory gate; other paths document their policy and remain fail-closed.
No network activation, no Genesis/consensus/economics change.
