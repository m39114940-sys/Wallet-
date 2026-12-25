# P2P network protection — Stage 2 (inventory and primitives)

## Status

Candidate implementation on a review branch. Admission was first mandatory on
`POST /hello`; it now also covers gossip, chain sync and RPC as mapped in
[hashcash-coverage-source-diversity-v1.md](./hashcash-coverage-source-diversity-v1.md). This document adds the inventory of all other network entry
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

## Stage 4: enforced P2P abuse limits

The limits below are always active on the peer HTTP server (`node/node.js`) and the external miner HTTPS listener (`node/external-miner-https-transport.js`). They are driven by one validated config object in `node/p2p-abuse-limits.js`. There is no disable switch. Before this stage the peer server had a 1 MB body limit, a per-address token bucket (200 requests/sec, burst 400), handshake/auth table caps, and sync page/session caps. It had no connection caps, per-connection rate cap, outstanding-request caps, bounded dispatch queue, or socket/header timeouts. The miner listener already had a 1 KB body cap, per-address rate limit, global connection cap, header/request timeouts, and one active job; it was missing per-peer connection and outstanding-request caps and a bounded queue.

### Limits, defaults, and hard bounds

| Config key | Default | Hard maximum | Applies to |
|---|---:|---:|---|
| `maxMessageBytes` | 1,000,000 | 8,000,000 | Incoming body cap per request, checked from `Content-Length` before reading and while streaming; larger requests get HTTP 413. |
| `maxPerConnectionRatePerSec` | 200 | 2,000 | Message rate on one connection. |
| `maxPerConnectionBurst` | 400 | 4,000 | Burst on one connection. |
| `maxPerPeerRatePerSec` | 200 | 2,000 | Message rate per source address across connections. |
| `maxPerPeerBurst` | 400 | 4,000 | Burst per source address. |
| `maxRateBuckets` | 10,000 | 100,000 | Bounded token-bucket table for source addresses. |
| `maxConnectionsPerPeer` | 64 | 1,024 | Simultaneous connections from one source address. |
| `maxConnectionsGlobal` | 512 | 100,000 | Simultaneous connections to one listener. |
| `maxOutstandingRequestsPerPeer` | 16 | 256 | Accepted requests in progress or queued per source address. |
| `maxOutstandingRequestsTotal` | 128 | 2,048 | Accepted requests in progress or queued on one listener. |
| `maxConcurrentRequests` | 64 | 1,024 | Requests actively processed at once. |
| `maxQueueLength` | 64 | 4,096 | Waiting requests; a full queue rejects and retains nothing. |
| `maxHeaderBytes` | 16,384 | 65,536 | HTTP request header cap. |
| `headersTimeoutMs` | 10,000 | 60,000 | Time allowed to receive request headers. |
| `requestTimeoutMs` | 15,000 | 120,000 | Time allowed to receive one request. |
| `keepAliveTimeoutMs` | 5,000 | 60,000 | Idle keep-alive time. |
| `maxRequestsPerSocket` | 1,000 | 100,000 | Requests served on one HTTP connection. |

The external miner listener keeps its existing rate defaults (burst 30, 10/sec), 1 KB body cap, 1,000 global connection cap, and 8 KB header cap. It uses the shared defaults for per-peer connections (64), outstanding requests (16 per peer, 64 total), concurrency (32), and queue length (32), with the same hard bounds.

### Rejection reasons and behavior

Every enforced rejection logs a stable line `p2p-reject code=<CODE> peer=<peer>` through the node or transport logger. A single over-limit event does not ban or permanently drop an honest peer. Rate, outstanding, and queue rejections return HTTP 429 or 503 and keep the connection open. An oversized request returns HTTP 413 and closes only that request connection. Connection-cap excess closes the new socket before TLS/HTTP work, without touching existing connections.

| Reason code | HTTP status | Meaning |
|---|---:|---|
| `P2P_MESSAGE_TOO_LARGE` | 413 | Body exceeds `maxMessageBytes` by declared length or during streaming. |
| `P2P_BAD_CONTENT_LENGTH` | 400 | Invalid `Content-Length`. |
| `RATE_LIMITED` | 429 | Per-peer message rate limit reached. |
| `P2P_CONNECTION_RATE_LIMITED` | 429 | Per-connection message rate limit reached. |
| `P2P_PEER_CONNECTION_LIMIT` | socket closed | Per-peer connection cap reached. |
| `P2P_GLOBAL_CONNECTION_LIMIT` | socket closed | Global connection cap reached. |
| `P2P_PEER_OUTSTANDING_LIMIT` | 429 | Per-peer outstanding-request cap reached. |
| `P2P_GLOBAL_OUTSTANDING_LIMIT` | 429 | Total outstanding-request cap reached. |
| `P2P_QUEUE_FULL` | 503 | Dispatch queue is full; the request is not retained. |
| `P2P_ABUSE_CONFIG_INVALID` | startup error | Unknown key, non-integer, or value outside the hard bounds. |
| `MINER_BODY_TOO_LARGE` | 413 | Miner body exceeds 1 KB. |
| `MINER_LIMIT_CONFIG_INVALID` | constructor error | Miner transport limit is invalid or outside its bounds. |

### Raising limits safely

Put only the keys to change in a JSON file and pass it to the node CLI:

```json
{ "maxConnectionsPerPeer": 128, "maxOutstandingRequestsTotal": 256 }
```

```bash
node node/cli.js --mode relay --port 8001 \
  --data ./data/node-1 --genesis ./net/genesis.json \
  --identity ./net/node-identity.json --trust ./net/trust.json \
  --p2p-abuse-config /secure/p2p-abuse.json
```

The file must be a regular, non-symlink JSON file of at most 64 KB. Unknown keys, non-integers, zero, negative values, and values above the hard maximum fail startup with `P2P_ABUSE_CONFIG_INVALID` (CLI exits with status 2). Increase values only in small steps and keep every value at or above the expected honest peer load. Never set a value to zero or bypass the check to restore service during a flood; restore honest capacity by raising a bounded limit from a reviewed file and restarting. Production signing stays disabled.
