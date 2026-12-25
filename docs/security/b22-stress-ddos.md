# B22 — Stress and DDoS resilience (P1-03)

## Invariants

- Transaction pressure is bounded by explicit mempool caps (count and bytes); over-cap submissions are rejected with a typed error.
- Duplicate and malicious messages are rejected by explicit limits (rate, abuse, size) with a metric, and the connection is closed without resource leak.
- Under packet loss and delay, nodes resync and converge on identical state root, finalized blocks, and tip.
- Input bounds (HTTP/JSON-RPC and P2P body size, timeouts, per-source connection caps) reject oversized input before large allocation.
- No economics, Genesis, fee numbers, or consensus rules changed.

## Transaction pressure

- Mempool enforces `MAX_MEMPOOL` (5000) and a byte budget (`maxMempoolBytes`, default 8 MiB, hard limit 64 MiB).
- Over-count: `MEMPOOL_FULL`. Over-bytes: `MEMPOOL_BYTES_FULL`. Both leave pool state unchanged.
- Admittance bounds are asserted by `node.status().mempoolBytesLimit` and `node.mempoolBytes`.

## Duplicate and malicious messages

- Replay detection: `P2P_REPLAY_DETECTED`.
- Oversized message: `P2P_MESSAGE_TOO_LARGE` (rejected before allocation).
- Rate limit: `P2P_RATE_LIMITED`, `P2P_CONNECTION_RATE_LIMITED`.
- Connection caps: `P2P_PEER_CONNECTION_LIMIT`, `P2P_GLOBAL_CONNECTION_LIMIT`.
- Outstanding request caps: `P2P_PEER_OUTSTANDING_LIMIT`, `P2P_GLOBAL_OUTSTANDING_LIMIT`.
- Queue full: `P2P_QUEUE_FULL`.

## Packet loss and delay

- Two real nodes over hybrid transport resync after an outage; recovered node matches a never-lost node on state root, finalized blocks, and tip.

## Input bounds

- HTTP body: `TOO_LARGE` / `P2P_MESSAGE_TOO_LARGE` before allocation.
- Rate limiter per source: `makeLimiter` returns false beyond burst.
- Timeouts: `P2P_TIMEOUT_EXCEEDED`, request/header timeouts.

## Metrics

- `snn_mempool_transactions`, `snn_mempool_bytes`, `snn_mempool_bytes_limit`.
- Hybrid transport counters: `snn_hybrid_*`.
- Health snapshot: `snn_health_ok`, `snn_health_errors`.

## Test coverage

| Scenario | Test | Error code | Metric |
|---|---|---|---|
| Mempool transaction cap | `tests/b22-stress-ddos.test.js` "B22: mempool transaction cap rejects when full and does not grow" | `MEMPOOL_FULL` | `snn_mempool_transactions` |
| Mempool byte budget | "B22: mempool byte budget rejects oversized payload before state allocation" | `MEMPOOL_BYTES_FULL` | `snn_mempool_bytes` |
| P2P message size | "B22: P2P message size limit rejects oversized payload before allocation" | `P2P_MESSAGE_TOO_LARGE` | `snn_health_errors` |
| Abuse limits | "B22: abuse limits reject unknown keys and out-of-range values" | `P2P_ABUSE_CONFIG_INVALID` | n/a |
| HTTP body size | "B22: HTTP body size cap rejects large body before allocation" | `TOO_LARGE` | n/a |
| Rate limiter | "B22: per-source rate limiter rejects burst beyond limit" | `P2P_RATE_LIMITED` | n/a |
| Metrics expose bounds | "B22: metrics expose mempool bounds" | n/a | `snn_mempool_bytes_limit` |
| Million-op pressure | "B22: fast-forward million-op pressure finishes quickly" | n/a | n/a |
| Two-node resync | "B22: two-node sync after outage yields identical state" | n/a | `snn_block_height` |
| Malformed body | "B22: malformed JSON body rejected" | `BAD_JSON` | n/a |
EOF
echo done