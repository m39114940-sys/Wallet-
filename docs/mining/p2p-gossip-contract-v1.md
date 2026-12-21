# P2P mining gossip message contract v1

**Status:** implemented as a standalone schema/validation module; not yet connected to the live peer transport or block-production path. This is not a mining activation or a consensus change.

## Envelope

Every message has exactly these fields:

- `version`: protocol version, currently `1`.
- `type`: one of `WORK_ANNOUNCE`, `WORK_REQUEST`, `WORK_RESPONSE`, `WORK_SOLUTION`, `WORK_STATUS`, or `WORK_REJECT`.
- `chainId` and `genesisHash`: both must match the receiver's locally configured chain.
- `senderNodeId`: must equal the node identity authenticated by the existing pinned-TLS and challenge-response peer channel. A body field alone never authenticates a peer.
- `messageId`: 32-byte random identifier encoded as 64 lowercase hexadecimal characters.
- `sequence`: positive safe integer for sender-side ordering/diagnostics.
- `issuedAt` and `expiresAt`: safe-integer millisecond timestamps.
- `hopCount`: relay count, bounded to eight.
- `payload`: exact type-specific schema; unknown fields are rejected.

The receiver rejects an envelope that exceeds 16 KiB, lives longer than 60 seconds, is older than the permitted 60-second window, or is more than five seconds in the future. The payload is copied from plain data properties only; accessors, symbol keys, exotic prototypes, and unknown keys are refused.

## Payloads

| Type | Required payload |
|---|---|
| `WORK_REQUEST` | `requestId`, `knownTip { height, hash }`, `supportedVersions` |
| `WORK_ANNOUNCE` / `WORK_RESPONSE` | `job` with the exact v1 mining-job fields and a recomputed job commitment |
| `WORK_SOLUTION` | `jobId`, non-negative safe-integer `nonce` |
| `WORK_STATUS` | `jobId`, bounded status enum |
| `WORK_REJECT` | `requestId`, bounded rejection-code enum |

A work announcement cannot extend beyond its committed job expiry. The receiver checks the job commitment, but this message module does not replace `verifyMiningSubmission`: each receiver must still compare the job to its current local chain tip and locally derived target, verify PoW, rebuild the candidate locally, and run ordinary block validation.

## Replay handling

`MiningGossipReplayGuard` is a bounded, in-process replay cache keyed by chain, Genesis, authenticated sender, and message ID. It expires entries and fails closed when full. **It is not durable and is not shared between nodes or across process restarts.** Therefore it is only a local transport safeguard; duplicate delivery must remain harmless at the job/submission layer. It is not a global coordinator or consensus barrier.

## Security boundaries

- A mining message or miner identity grants no validator, signer, Witness, proposer, or voting authority.
- TLS pinning and the existing node challenge-response authenticate the peer; this module binds the envelope's claimed sender to that already-authenticated identity.
- Relays must not rewrite the job, chain context, target, or payout information. This v1 contract contains no payout field.
- A transport acknowledgement is not block acceptance or finality.
- No Genesis, consensus, PoW activation, rewards, fees, validator membership, Testnet, or Mainnet settings are changed.

## Remaining integration work

1. Add bounded message routes to the existing authenticated peer transport and bind each request to its authenticated peer ID.
2. Broadcast only candidates assembled by a locally eligible node; never accept miner-selected target, timestamp, parent, or Merkle root.
3. Route valid solutions through local PoW verification and the ordinary block-validation/consensus pipeline.
4. Add multi-node tests for propagation, peer loss, duplicate/replay, stale/wrong-chain jobs, conflicting tips, restart, partition, and malicious bootstrap/eclipsing.
5. Keep mobile/browser clients as miners only. Test physical Android devices and low-memory systems separately from CI.
6. Do not activate independent mining or merge dependent drafts until exact-head CI and independent security review pass.
