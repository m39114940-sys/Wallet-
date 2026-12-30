# P2P Mining Distribution (B98)

## Protocol messages
- Job announce: `announceJob(job)` with jobId, height, expiresAt.
- Job request: `requestJob(jobId)`.
- Share submit: `submitShare(peerId, share)` with signed share.
- Share ack: `ackShare(shareId)`.

## Signed share fields
jobId, height, nonce, minerId, minerPublicKey, signature, shareId.

Payload signed: `jobId:height:nonce:minerId` with Ed25519.

## Rejection cases
- untrusted peer
- unknown/unregistered miner
- miner public key mismatch
- invalid signature
- unknown/expired job
- height mismatch
- duplicate share
- share id mismatch
- rate limit (stress guard)
- transport failure (fail-closed)

## Proposed limits (owner decision)
- shares per peer per second: StressGuard default 50.
- job expiry: caller-defined, max 60s recommended.

## Open items
- Real transport integration, production key management, economic rewards untouched.