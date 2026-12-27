# Open Mining Protocol

This document describes the open protocol that any third party can use to build
a mining application on SmartNode Network (SNN). There is no central mining
server: miners talk to peers they choose, sign shares with their own Ed25519
key, and submit work over the existing P2P mining messages.

## Messages

Mining work flows through the versioned P2P messages defined in
`node/p2p-mining-messages.js` (`MINING_PROTOCOL_VERSION = 1`):

- `WORK_ANNOUNCE` — a peer announces a job.
- `WORK_REQUEST` — a miner requests work.
- `WORK_RESPONSE` — a peer grants a nonce range.
- `WORK_SOLUTION` — a miner submits a found share.
- `WORK_STATUS` — status update.
- `WORK_REJECT` — rejection with reason.

Every message is bound to `chainId`, `genesisHash`, `senderNodeId`, `messageId`,
`sequence`, `expiresAt`, and `hopCount`. Messages expire and are rejected after
`MAX_HOP_COUNT` hops.

## Keys

Miners are identified by an Ed25519 key pair (`mining/identity.js`). The miner
id is `sha256("SNN-MINER-v1:" + publicKeyHex)`. There is no registration: a
miner exists as soon as it has a key. Shares are signed with the private key and
verified against the public key.

## Canonical JSON

All hashes use `canonicalJson` from `chain/crypto.js` (sorted keys). PoW
preimage uses domain `snn-pow-v1` (see `chain/pow.js` and
`mining/browser-sha256.js`).

## Job lifecycle

A job is an immutable commitment to a block template (`node/mining-job-contract.js`):

- `jobId = sha256("snn-mining-job-v1:" + canonicalJson(fields))`.
- Nonce space: 65536 per request, 1,000,000 per job maximum.
- TTL: at most 60 seconds.
- A job is rejected if expired, stale (no longer extends the chain tip),
  forged (bad id), or conflicting (same height/parent, different target).

## Versioning

Protocol version is carried in every message (`version` field). Implementations
must reject unknown versions. Job schema version is `1`.

## Building a miner

1. Generate or load an Ed25519 key (`mining/identity.js`).
2. Connect to one or more peers (`mining/peer-pool.js`).
3. Request work, compute shares (`mining/session.js`), respecting resource
   limits (`mining/resource-guard.js`).
4. Submit signed shares over `/mining/solution` or P2P messages.
5. Rewards are recorded in the reward ledger (`node/reward-security.js`).

See `examples/mining-framework-example.mjs`.
