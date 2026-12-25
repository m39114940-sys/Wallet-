# B20 — Hybrid crypto coverage, downgrade resistance and key rotation (P1-01)

## Scope

- Inventory every place that performs key exchange, signing, or key storage.
- Close classical-only paths where a downgrade is possible.
- Add hybrid key rotation with an overlap window and durable recovery.
- Record the post-quantum readiness plan.

## Inventory

Status values: **hybrid**, **classical-only**, **not applicable**.

| # | File and function | Operation | Status |
|---|---|---|---|
| 1 | `node/hybrid-encryption-envelope.js` `seal()` / `open()` | Key exchange + AEAD | hybrid |
| 2 | `node/hybrid-message-channel.js` `sealChannelMessage()` / `openChannelMessage()` | Message channel | hybrid |
| 3 | `node/hybrid-mining-transport.js` `HybridPeerTransport.handshake()` | Peer key exchange | hybrid (hardened) |
| 4 | `node/hybrid-mining-transport.js` `HybridPeerTransport.seal()` | Outbound encryption | hybrid |
| 5 | `node/hybrid-mining-transport.js` `HybridPeerTransport.open()` | Inbound decryption with overlap | hybrid |
| 6 | `node/hybrid-mining-transport.js` `HybridPeerTransport.rotateKeys()` | Hybrid key rotation | hybrid |
| 7 | `node/hybrid-signature-envelope.js` `encodeHybridSignatureEnvelope()` / `decode...()` | Hybrid signature container | hybrid |
| 8 | `node/hybrid-signature-verifier.js` `verifyHybridSignatureEnvelope()` | AND verification (Ed25519 + ML-DSA-65) | hybrid |
| 9 | `node/hybrid-validator-envelope.js` `encodeHybridConsensusPayload()` / `decode...()` | Consensus payload | hybrid |
| 10 | `node/chain-node.js` `ensureHybridPeer()` | Peer capability check | hybrid (hardened) |
| 11 | `node/chain-node.js` `post()` with hybrid configured | Block/tx/evidence propagation | hybrid (no plaintext fallback) |
| 12 | `node/chain-node.js` `/hybrid/keys`, `/hybrid/handshake`, `/hybrid` | Hybrid endpoints | hybrid |
| 13 | `node/chain-node.js` plaintext `/block`, `/tx`, ... when hybrid enabled | Legacy peer path | not applicable (gated, returns 410) |
| 14 | `chain/crypto.js` `signText()` / `verifyText()` | Validator signing | classical-only (no hybrid consensus signing active) |
| 15 | `node/handshake.js` `challenge()` / `verify()` | Node identity handshake | classical-only (Ed25519 node identity) |
| 16 | `node/identity.js` `signHello()` | Node identity proof | classical-only |
| 17 | `node/validator-signer-journal.js` `sign()` / `verify()` | Anti-equivocation signing | classical-only |
| 18 | `node/signer-cli.js` startup signing | Remote signer proof | classical-only |
| 19 | `node/keystore-provider.js` all providers | Key storage and signing | classical-only (Ed25519) |
| 20 | `node/wallet-storage.js` encrypt/decrypt | Wallet key storage | classical-only (AES-256-GCM + Ed25519 seed) |
| 21 | `js/signing.js` `createAccount()` | Account key generation | classical-only |
| 22 | `node/remote-validator-signer-service.js` `sign()` | Remote signing | classical-only |
| 23 | `node/witness-v2-key-invocation.js` verification | Witness signing verification | classical-only |
| 24 | `node/mining-lease-*` reward/lease signing | Mining rewards | classical-only |

Counts: 24 paths total; 12 hybrid after this batch; 8 classical-only by design; 4 not applicable/gated. Before this batch, 4 paths were classical-only in a downgrade-capable way: `ChainNode.post()` plaintext fallback, `ChainNode.ensureHybridPeer()` ignoring handshake failure, `HybridPeerTransport.handshake()` accepting missing capability material, and `HybridPeerTransport.open()` accepting an omitted or wrong suite. After this batch: 0 downgrade-capable classical-only paths.

## Downgrade resistance

- A peer cannot omit `x25519PublicKey` or `mlkemPublicKey`: `HybridPeerTransport.handshake()` rejects with `HYBRID_TRANSPORT_BAD_KEYS`.
- A peer cannot mislabel its suite as `plain`, `none`, or `classical`: handshake rejects with `HYBRID_TRANSPORT_SUITE_MISMATCH` or `HYBRID_TRANSPORT_DOWNGRADE`.
- A peer cannot truncate or mislabel a hybrid message: `HybridPeerTransport.open()` rejects with `HYBRID_TRANSPORT_SUITE_MISMATCH`, `HYBRID_TRANSPORT_VERSION_MISMATCH`, or decryption failure.
- When hybrid transport is configured, `ChainNode.post()` no longer falls back to plaintext. It throws a typed `HybridTransportError`.
- When hybrid transport is configured, plaintext peer paths return `HYBRID_PLAINTEXT_DISABLED`.

## Hybrid key rotation

- `HybridPeerTransport.rotateKeys(nextKeys, nextSecret, options)` rotates the local hybrid key pair.
- The previous key remains usable for `rotationWindowMs` (default 60000 ms) so messages in flight still open.
- After the window, the previous key is refused.
- Rotation state is written with `writeCrashSafeJson` before in-memory mutation. A crash during the write leaves the previous durable key. A crash after the write leaves the new key.
- On construction, `#loadPersistedState()` restores the durable current and unexpired previous keys.
- Aliases: `rotate`, `rotateKey`, `rotateHybridKeys`, `rotateLocalKeys`.

## Post-quantum readiness plan

### What we use now

- Hybrid key establishment: X25519 + ML-KEM-768.
- Hybrid signature verification prototype: Ed25519 + ML-DSA-65 (isolated verifier, not on the consensus path).
- Canonical versioned envelopes with explicit algorithm identifiers.

### What is missing

- ML-DSA is not used for production validator signing or block certificates.
- No validator key enrollment or rotation for ML-DSA keys.
- No consensus activation rule for hybrid signatures.
- No performance budget decision for 3309-byte signatures.

### Switch order

1. Keep the versioned hybrid signature envelope and isolated verifier.
2. Add a reviewed validator key registry binding both public keys to a key epoch.
3. Wire verification into consensus behind an explicit activation height.
4. Add durable key enrollment and rotation for ML-DSA.
5. Only after activation, remove Ed25519-only acceptance.

### Formats that would need to change

- Validator key records and keystore files.
- Block certificates and consensus messages.
- Signer journal records.
- Wallet key storage and backup formats.
- Network handshake capability advertisements.

### ML-DSA status

ML-DSA verification is already half-present in `node/hybrid-signature-verifier.js` and the CI cross-check. This batch does not finish consensus integration; it leaves signing unimplemented and documents the gap. No ML-DSA signing code was added.