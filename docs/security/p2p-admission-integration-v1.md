# P2P admission integration contract (v1)

## Status

Implemented on the candidate stack: the HTTP peer-introduction path advertises Admission protocol version 1, issues a chain/purpose/payload-bound challenge, and requires a valid proof on `POST /hello`. The same proof gate now also covers gossip tx/block/consensus/evidence, chain sync request and response, and RPC; see [hashcash-coverage-source-diversity-v1.md](./hashcash-coverage-source-diversity-v1.md). The client refuses to dial peers that do not advertise the required version and purpose. This is an intentional no-downgrade policy; mixed-version peer introduction requires both sides to upgrade.

This candidate is not a production-readiness declaration. It still lacks an independent monotonic anti-rollback anchor, broad multi-node/mixed-version testing, and an operator-reviewed secret rotation/recovery procedure. Do not activate it on a live network until the remaining gates below are satisfied.

## Security boundary

The HMAC key used by `createAdmissionChallenge` is verifier-local secret material. It MUST NOT be sent to peers, embedded in a challenge response, logged, or reused as a network-wide shared secret. A remote peer needs only the opaque challenge and its scope to perform the work; only the verifier uses the secret to authenticate the challenge.

Each node must have a separately provisioned, high-entropy admission secret with a documented rotation/recovery procedure. It must be loaded from protected local configuration, never generated afresh on every restart, and never committed to the repository. A node without a valid secret and a healthy durable replay ledger must fail closed for any route explicitly configured as admission-protected.

## Required request flow

1. Apply a cheap connection/IP limiter and strict HTTP header/body size limits before parsing an untrusted body.
2. Issue a short-lived challenge scoped to the exact chain ID, route purpose, and digest of the exact canonical request bytes (or a versioned canonical encoding). Do not hash a reserialized JavaScript object whose key ordering or number representation may differ between clients.
3. Return only the challenge fields and protocol version. Never return the HMAC secret.
4. The client solves the proof and submits it with the original request. The client must bind the proof to the same request bytes it will send.
5. The server verifies challenge MAC, expiry, chain, purpose, payload digest, and proof-of-work before expensive parsing, signature verification, database access, or state mutation.
6. The server durably consumes the challenge nonce in the replay ledger before authorizing the protected operation. A ledger error, uncertain fsync, lock loss, or replay must reject the request.
7. Only after successful admission may the existing route handler run. Admission must not replace transaction signatures, peer identity signatures, TLS pinning, consensus certificates, or authorization checks.

## Route policy

Admission must be introduced as an explicit per-route policy, not a blanket middleware that accidentally blocks health checks or consensus recovery.

| Route family | Purpose scope | Payload binding | Notes |
| --- | --- | --- | --- |
| `POST /hello` | `p2p-hello-v1` | Exact hello body bytes | Candidate branch requires capability version 1, Hashcash, durable replay consumption, and the existing signed nonce handshake. No legacy fallback. |
| Peer discovery / dialing | `peer-discovery` | Canonical peer target and protocol version | Apply outbound and inbound limits separately. |
| `POST /sync` and snapshot transfer | `snapshot-request` | Exact request body and requested range | Enforce byte, item-count, and CPU budgets independently. |
| Gossip / block / consensus messages | Route-specific purpose | Exact signed envelope bytes | Never make proof-of-work a substitute for consensus signatures or validity checks. |
| `POST /rpc`, `/tx`, `/evm-tx` | Route-specific purpose | Exact request bytes | Do not reject ordinary user transactions solely because they lack a peer-admission token unless the public API policy explicitly requires it. |

Read-only health/status endpoints should remain cheap and separately rate-limited. They should not share an admission purpose or replay namespace with peer-authentication requests.

## Protocol and compatibility requirements

- Add an explicit protocol version and capability negotiation before making proof-of-work mandatory.
- During rollout, define a bounded compatibility window and a clear downgrade policy. Never silently accept an unauthenticated fallback on a route marked mandatory.
- Keep per-purpose difficulty bounded by local policy; clients must not choose their own difficulty.
- Make challenge TTL short and enforce both per-IP and global pending-challenge limits.
- Avoid solving proof-of-work on the server's event loop. Client implementations should support cancellation, deadlines, and device-aware work limits.
- Bind the challenge to the exact operation and payload so a valid proof cannot be repurposed across routes or bodies.
- Ensure failed proof attempts cannot consume another peer's challenge or grow unbounded in-memory state.
- Redact challenge MACs and secrets from logs; challenge nonces and proof digests should be handled as security metadata.

## Durable replay and rollback boundary

The durable ledger plus the existing node-wide storage lock prevents concurrent local writers and ordinary restart replay. It does not by itself prevent an operator or attacker from restoring an older, internally valid backup. Before production use, the deployment must add an independently protected monotonic high-water anchor (for example, an external witness or hardware-backed monotonic state) and define recovery behavior when the local ledger is behind that anchor. A second file in the same data directory is not an independent anchor.

## Required tests before enabling any route

- Two independent nodes complete the version-negotiated challenge/response over HTTP and mutual TLS.
- A proof for one route, chain, or body is rejected on every other route/chain/body.
- Replays are rejected after restart and after concurrent requests; uncertain write/fsync and lock loss fail closed.
- Malformed, oversized, slow, and accessor/prototype-polluted inputs are rejected before expensive work.
- Pending-challenge exhaustion, per-IP limits, global limits, cancellation, and client timeouts are tested.
- Old/new protocol interoperability and downgrade attempts are tested.
- A restored stale ledger is detected by the independent high-water anchor.
- Full network integration tests verify that normal signed transactions, consensus recovery, and peer synchronization still work.



The independent anchor contract and crash-ordering requirements are specified in [p2p-admission-rollback-anchor-v1.md](./p2p-admission-rollback-anchor-v1.md). This is a design gate, not an implemented provider. The handshake suite also includes a concurrent duplicate-proof test; this must pass in CI before the candidate stack advances.

## Enablement rule

Do not enable mandatory admission on any production route until the secret lifecycle, exact-byte payload binding, protocol negotiation, client solver, durable replay integration, independent anti-rollback anchor, and end-to-end tests are implemented and reviewed. The current PR stack intentionally stops before that point.
