# Piece 28: peer scale ceiling and restart under load

Date: 2027-01-01. Scope: Phase 5 performance and scaling, second part.

This document records the two gaps closed in Piece 28:

1. Peer scale ceiling: a deterministic test and a real measured ceiling for many
   simultaneous peer connections through the real HTTP admission path.
2. Node restart under sustained load: a deterministic forced restart while a node
   is mid block production and accepting concurrent transactions.

No production consensus, Genesis, election, participant, `transactionsRoot`,
block format, mainnet economics, signing, bridge, EVM, or policy flag was changed.
All existing P2P abuse limits and admission gates keep their production defaults
and fail-closed behaviour. No new stable reason code was added.

## Gap 1: peer scale ceiling

### Reused limits and stable reason codes

The existing admission path in `createHttpServer` (`node/chain-node.js`) enforces
these limits. Piece 28 reuses them without raising or weakening any cap:

| Limit | Production default | Hard upper bound | Source |
|---|---:|---:|---|
| Connections per peer | 64 | 1,024 | `P2P_ABUSE_LIMIT_DEFAULTS` / `P2P_ABUSE_LIMIT_BOUNDS` |
| Connections global | 512 | 100,000 | `P2P_ABUSE_LIMIT_DEFAULTS` / `P2P_ABUSE_LIMIT_BOUNDS` |
| Queue length global | 64 | 4,096 | `P2P_ABUSE_LIMIT_DEFAULTS` / `P2P_ABUSE_LIMIT_BOUNDS` |
| Concurrent requests | 64 | 1,024 | `P2P_ABUSE_LIMIT_DEFAULTS` / `P2P_ABUSE_LIMIT_BOUNDS` |
| Outstanding requests per peer | 16 | 256 | `P2P_ABUSE_LIMIT_DEFAULTS` / `P2P_ABUSE_LIMIT_BOUNDS` |
| Outstanding requests total | 128 | 2,048 | `P2P_ABUSE_LIMIT_DEFAULTS` / `P2P_ABUSE_LIMIT_BOUNDS` |
| Queue per peer | 8 | `min(maxQueuePerPeer, maxQueueLength)` | `VALIDATED_PROTOCOL_CONFIG.p2p.maxQueuePerPeer` |

Reused stable reason codes (no new code):

- `P2P_PEER_CONNECTION_LIMIT`: the source peer already has the per-peer connection cap.
- `P2P_GLOBAL_CONNECTION_LIMIT`: the server already has the global connection cap.
- `P2P_PEER_QUEUE_FULL`: the source peer already has the per-peer queue cap (HTTP 503).
- `P2P_QUEUE_FULL`: the server already has the global queue cap (HTTP 503).

The connection cap destroys the overflow socket immediately in the server
`connection` listener. The queue caps refuse the task at `BoundedPeerQueue.enqueue`
and retain nothing. The server does not grow a peer map or queue entry past its cap.

### Deterministic tests

`tests/piece28-peer-scale.test.js` uses the real `createHttpServer` and real TCP
sockets with event-driven waits. It uses no sleeps for correctness and makes no
elapsed-time assertions.

- Test 1 fills the default caps: 64 connections from one source, then 8 sources ×
  64 = 512 global connections. A 65th connection from the same source is destroyed
  with `P2P_PEER_CONNECTION_LIMIT`; a fresh source at the global cap is destroyed
  with `P2P_GLOBAL_CONNECTION_LIMIT`. Server counters stay at 512 total / 8 peers.
  All sockets are destroyed together; the test waits until total and peer count
  are 0, reconnects from all 8 sources, and verifies `/status` returns 200.
- Test 2 lowers queue limits through the real server options
  (`maxConcurrentRequests: 1`, `maxQueueLength: 10`) and uses held `node.run`
  promises as a deterministic pause. It fills 8 same-peer queue slots, then the
  10-slot global queue. The next same-peer request returns
  `P2P_PEER_QUEUE_FULL`; the next other-peer request returns `P2P_QUEUE_FULL`.
  The queue stays bounded (active 1, queued 10, rejected 2). After release, all
  accepted requests return 200, counters return to 0, and a new request returns 200.

### Measured ceiling

Tool: `node scripts/bench-peer-scale.mjs` (run from the repository root on Linux;
the script requires Linux distinct 127/8 loopback source addresses for multi-peer
stages).

Environment measured:

- Hardware / VM: 2 vCPU cloud VM, 4,096 MiB RAM, x86_64 (`process.arch=x64`),
  CPU model reported as `unknown` by the VM.
- OS: Linux kernel `4.19.0-gvisor`, Ubuntu 24.04.5 userland.
- Node.js: `v24.22.1`.
- Server memory and file descriptors are measured in a child process that runs
  the real `ChainNode` and `createHttpServer`; client sockets are in the parent
  process. The child is started with `--expose-gc` and garbage collection runs
  before baseline and peak snapshots.
- Production defaults are unchanged. The 2,048 and queue-cap stages pass
  benchmark-only `createHttpServer` options in separate child processes, below
  the hard bounds.

Default production ceiling stage (8 sources × 64 = 512 connections):

| Metric | Measured |
|---|---:|
| Accepted connections at peak | 512 |
| Peer count at peak | 8 |
| Bulk wave accept time | 0.113 s |
| Bulk wave accept rate | 4,539.2 connections/s |
| Isolated connect + admission latency (32 samples) | p50 0.281 ms, p95 0.820 ms, p99/max 3.172 ms |
| Bulk-wave client connect latency (includes client event-loop queuing) | p50 65.498 ms, p95 94.123 ms, p99 94.628 ms, max 94.703 ms |
| Server RSS delta | 5.80 MiB (189.39 → 195.19 MiB), about 11,872 bytes/connection |
| Server heap used delta | 1.91 MiB, about 3,903 bytes/connection |
| Server external delta | −0.19 MiB, about −388 bytes/connection |
| Server file descriptors | 21 baseline → 533 peak, delta 512 (1.000 fd/connection) |
| Peer overflow | destroyed socket, code `P2P_PEER_CONNECTION_LIMIT`, 22.401 ms |
| Global overflow | destroyed socket, code `P2P_GLOBAL_CONNECTION_LIMIT`, 1.383 ms |
| Connection total after overflows | 512 (no growth) |
| Mass disconnect cleanup | 158.322 ms to total 0 / peers 0 |
| Recovery `/status` | HTTP 200, 9.903 ms |
| RSS after disconnect / recovery | 195.63 / 195.63 MiB (heap used 20.77 MiB after disconnect) |

Configured 2,048 connection ceiling stage (32 sources × 64, benchmark-only
`maxConnectionsGlobal: 2048`):

| Metric | Measured |
|---|---:|
| Accepted connections at peak | 2,048 |
| Peer count at peak | 32 |
| Bulk wave accept time | 1.215 s |
| Bulk wave accept rate | 1,685.7 connections/s |
| Isolated connect + admission latency (32 samples) | p50 0.211 ms, p95 0.869 ms, p99/max 1.026 ms |
| Bulk-wave client connect latency (includes client event-loop queuing) | p50 226.799 ms, p95 1,184.377 ms, p99 1,190.727 ms, max 1,191.040 ms |
| Server RSS delta | 27.00 MiB (187.15 → 214.16 MiB), about 13,826 bytes/connection |
| Server heap used delta | 6.28 MiB, about 3,217 bytes/connection |
| Server external delta | −0.19 MiB, about −97 bytes/connection |
| Server file descriptors | 21 baseline → 2,069 peak, delta 2,048 (1.000 fd/connection) |
| Peer overflow | destroyed socket, code `P2P_PEER_CONNECTION_LIMIT`, 1.015 ms |
| Global overflow | destroyed socket, code `P2P_GLOBAL_CONNECTION_LIMIT`, 0.925 ms |
| Connection total after overflows | 2,048 (no growth) |
| Mass disconnect cleanup | 301.607 ms to total 0 / peers 0 |
| Recovery `/status` | HTTP 200, 10.201 ms |
| RSS after disconnect / recovery | 215.73 / 214.84 MiB (heap used 20.97 MiB after disconnect) |

Queue cap stage (benchmark-only `maxConcurrentRequests: 1`,
`maxQueueLength: 16`; per-peer queue cap remains 8):

| Metric | Measured |
|---|---:|
| Active requests at cap | 1 |
| Per-peer queue cap observed | 8 queued |
| Global queue cap observed | 16 queued |
| Queue peak observed | 16 (never above `maxQueueLength`) |
| Rejected total | 2 |
| Accepted requests (all HTTP 200 after release) | 17 |
| Per-peer overflow | HTTP 503 `P2P_PEER_QUEUE_FULL`, 4.853 ms |
| Global overflow | HTTP 503 `P2P_QUEUE_FULL`, 1.674 ms |
| Queue after overflows | active 1, queued 16, maxLength 16, maxPerPeer 8 |
| Release drain | 7.512 ms to active 0 / queued 0 |
| Recovery `/status` | HTTP 200, 2.226 ms |
| Rejection log counts | `P2P_PEER_QUEUE_FULL`: 1, `P2P_QUEUE_FULL`: 1 |

The benchmark script validates the bounds above and exits non-zero if a bound
is broken. Connection counts and queue lengths are internal counters; elapsed
times and memory are observations from this VM, not test assertions.

## Gap 2: node restart under sustained load

The test `tests/piece28-restart-under-load.test.js` is deterministic:

- Fixed Ed25519 seeds derive the validator and all accounts.
- Fixed genesis timestamp and chain configuration, hybrid rules, easy target.
- A constant v1.1 send fee (`sendFeeMicro = maxSendFeeMicro = 1000`) makes the
  ledger-debited admission fee and the settlement record agree exactly.
- Restart points are forced by a test mining provider that pauses `assemble()`
  after it selects mempool transactions. No wall-clock wait is used for
  correctness.
- Concurrent transaction acceptance uses real `node.run(() => node.submitTx(tx))`
  calls while block production is paused.

Scenario:

1. Start node; submit tx1 (Alice → Bob); assemble/apply/commit block 1; verify
   the committed block, lifecycle `Committed`, settlement `Committed`, and
   sender/recipient ledger balances.
2. Submit tx2; start block 2 production and pause it after tx2 becomes `Selected`.
   Submit tx3 and tx4 concurrently through `node.run`; both are accepted
   `Queued`. Force restart while production is paused.
3. Restart on the same data directory: block 1 is retained at tip height 1 with
   the same hash; tx1 remains committed; tx2–tx4 survive in the durable mempool
   and fee holds remain held; no duplicate settlement exists.
4. Start block 2 production again on the restarted node and pause after tx2–tx4
   are selected. Submit tx5 concurrently; it is accepted `Queued`. Force a second
   restart while production is paused.
5. Restart again: block 1 is still tip height 1; tx2–tx4 are `Selected`, tx5 is
   `Queued`; durable mempool, lifecycle log, holds and settlement log agree.
6. Assemble/apply/commit block 2 with tx2–tx5. Verify block height/hash chain,
   mempool empty, all five lifecycle records `Committed` at the right height and
   block hash, all five settlement records `Committed`, and all fee holds
   settled with `charged + released == amount` and no `held` hold left.
7. Verify exact final balances: each sender is debited once per committed
   transaction (amount + recorded fee); Bob is credited once per committed
   transaction. Restart once more and compare tip, balances, lifecycle,
   settlements and empty mempool; replay of tx1/tx5 is refused with
   `NONCE_ALREADY_USED`; settling tx1 again is refused with `FEE_DOUBLE_DEBIT`.

The accounting helper checks every hold and settlement record after each restart:
pending holds must be `held` with `charged = released = refunded = 0` and match a
durable pending transaction in `Queued` or `Selected`; settled holds must have
`settled = true`, `charged + released = amount`, and a matching settlement record;
committed settlements must match `snnTransactions` height and block hash.

## What is not measured (honest limits)

- No real-internet latency, packet loss, NAT, or multi-region paths. All clients
  use loopback addresses on one Linux VM.
- No TLS/mTLS handshake cost. The benchmark server uses the plain HTTP admission
  path; install/TLS configurations are not measured here.
- No long-duration soak or hourly memory growth test. Memory is measured at one
  peak snapshot and after mass disconnect; RSS is not expected to return fully to
  baseline immediately after garbage collection.
- No gossip or transaction/block payload processing while at the connection cap.
  Connections are idle except for the recovery `/status` request.
- No Windows or macOS multi-source measurement. Distinct 127/8 loopback source
  peers require Linux.
- Bulk-wave client connect latency includes parent-process connection setup and
  event-loop queuing for the whole wave. Use the isolated probe numbers for
  per-connection admission latency.
- The restart test uses a constant v1.1 send fee. Dynamic send-fee slope and
  signed validator quorum voting are not exercised by this test.
- The numbers come from one cloud VM (gVisor kernel) and are not a capacity
  guarantee for other hardware or production hosts.
