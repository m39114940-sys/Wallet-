# P2P mining distribution (B52)

## Goal

A miner connects to several nodes through the existing P2P layer (`node/p2p-*.js`).
It takes work from any node and sends each share to every known node.
There is no central coordinator. HTTP endpoints stay available for tooling only.

## Messages

The P2P mining protocol (`node/p2p-mining-messages.js`) defines versioned messages.
B52 adds two logical messages on top of the existing work messages:

- `WORK`: a job announcement. Fields: `jobId`, `height`, `parentHash`, `merkleRoot`,
  `timestamp`, `target`, `nonceStart`, `nonceCount`, `issuedAt`, `expiresAt`.
- `SHARE`: a submitted solution. Fields: `jobId`, `minerId`, `pubkey`, `nonce`,
  `hash`, `signature`, `height`, `units`.

All messages keep the base fields: `type`, `version`, `chainId`, `genesisHash`,
`senderNodeId`, `messageId`, `sequence`, `expiresAt`, `hopCount`.

## Acceptance rules

A node accepts a `SHARE` only when all of these hold:

1. The message is not expired and the hop count is within bounds.
2. The `jobId` is known to this node (issued or announced).
3. The height matches the job height.
4. The hybrid signature (signature + PoW) verifies.
5. The PoW hash meets the target.
6. The share is not a duplicate.

## Deduplication

A share is identified by `sha256(pubkey + jobId + nonce + hash)`.
The first node to record the claim stores it in `RewardClaimStore`.
Later copies from other peers are ignored, so credit is recorded once.

## Invalid shares

A peer that sends an invalid share is recorded by the peer guard.
The node may disconnect the peer or lower its score. The policy is fail-closed:
an invalid share never grants credit.

## DDoS protection

See `node/p2p-abuse-limits.js`, `node/p2p-rate-limiter.js`, and `createHttpServer`
in `node/chain-node.js`. Limits are configurable through `p2pAbuseLimits`.
Defaults are conservative. Overflows return `429` or `503` with a reason code.
Bounded queues reject cleanly with `P2P_QUEUE_FULL` instead of growing memory.
Slow connections are closed by `headersTimeout` and `requestTimeout`.
Oversized messages are rejected before allocation with `P2P_MESSAGE_TOO_LARGE`.
