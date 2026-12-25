# P2P admission Hashcash proof-of-work v1

Status: verifier/issuer primitive wired into `POST /hello`, gossip (`/tx`, `/evm-tx`, `/block`, `/consensus`, `/evidence`), chain sync (`/sync`, `GET /blocks`) and `/rpc` through `node/p2p-admission-gate.js`, `node/p2p-admission-payload.js` and `node/p2p-request-admission.js`. See [hashcash-coverage-source-diversity-v1.md](./hashcash-coverage-source-diversity-v1.md) for the full coverage map. Not production-ready without an independent anti-rollback anchor and independent review.

## What it protects

- Makes repeated *expensive admission requests* consume measurable CPU work.
- Binds the proof to chain ID, request purpose, payload digest, a fresh random challenge nonce and a finite expiry.
- Authenticates the challenge with an HMAC key held by the issuing node, so a remote requester cannot lower difficulty or mint challenges.
- Uses bounded difficulty (1–28 leading zero bits) and a bounded TTL (maximum five minutes).
- Rejects accessor-backed records before reading properties.

## What it does not prove

- It does not detect whether a peer is a bot, human, phone or server.
- It does not establish unique identities or prevent Sybil peers.
- It does not replace per-IP/per-peer/global token buckets, connection caps, peer diversity, TLS authentication, or application-level quotas.
- It does not prevent replay by itself. The caller must persistently consume each challenge nonce (or maintain a durable bounded replay store) before accepting the protected operation.
- It does not make an unauthenticated endpoint safe if challenge issuance itself can be flooded. Challenge issuance must be cheap, rate-limited, and preferably gated by existing handshake/cookie checks.
- It does not replace block mining or consensus Proof of Work. It is only an admission cost for selected expensive P2P operations.

## Required integration

1. Generate the challenge only after cheap structural validation and before expensive peer admission work.
2. Use a dedicated per-node HMAC secret, rotated through secure local operations; never reuse validator, wallet or TLS private keys.
3. Bind payloadDigest to canonical bytes of the exact request.
4. Enforce a persistent one-time challenge ledger and atomically consume the nonce before performing the expensive action.
5. Combine with per-connection, per-peer, per-prefix and global rate limits; apply stricter quotas to untrusted peers.
6. Adapt difficulty conservatively from local load with strict minimum/maximum bounds; do not let remote clients select it.
7. Keep low-resource phones out of mandatory heavy work. This mechanism is for selected abuse-prone operations, not every packet or ordinary peer heartbeat.

## Security and operational cautions

- HMAC key compromise permits forged challenges; protect it separately from all signing keys.
- A powerful attacker can still solve work in parallel or outsource it. This is an economic friction mechanism, not a Sybil-proof identity system.
- Work verification costs CPU too; cap input sizes and verify only after cheap checks.
- Difficulty changes must not create a consensus fork: this is local admission policy, not a consensus validity rule.
- A production deployment needs load tests, replay-store crash tests, key-rotation tests and independent review.

No Genesis, consensus, validator membership, Witness quorum, mining schedule, wallet keys or Mainnet parameters are changed.


## Composed gate reference

`node/p2p-admission-gate.js` composes the Hashcash verifier with the durable replay ledger. It verifies the challenge first, then consumes the nonce durably, and only then returns an authorization result. Callers must not perform the protected expensive operation before this function returns successfully. A failed proof does not consume a nonce; a replay, malformed ledger result, or storage failure rejects the request.

This remains a library-level reference. It is not connected to actual peer-discovery or RPC handlers yet.
