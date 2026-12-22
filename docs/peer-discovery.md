# Peer discovery and authenticated gossip

## Scope

This feature adds bounded address discovery to the existing HTTPS node transport. It does not change Genesis, validator membership, consensus rules, token distribution, or the existing `--peer` configuration.

## Trust model

- The operator supplies a JSON trust list with `--trust <file>` and a local node identity with `--identity <file>`.
- Each trust entry binds a node ID to its Ed25519 public key and TLS certificate fingerprint. An optional HTTPS URL lets the node dial that peer automatically.
- Learned addresses are candidates only. They are never used for broadcast, synchronization, or consensus until a TLS-pinned connection and the existing challenge-response identity handshake both succeed.
- The network never edits the operator trust list and cannot make an unknown identity trusted.

## Resource limits

- At most 64 learned candidates and 16 automatically admitted peers per node.
- Each authenticated gossip source can add at most 8 candidates to the global pool. Candidate source quota is released when that candidate is admitted, rejected, or becomes the node's own address.
- At most four candidates are dialed per maintenance round.
- Peer lists are capped at 50 entries; the peer book considers at most 100 entries from a response.
- Invalid URLs are ignored. Only HTTPS URLs without credentials, query strings, or fragments are accepted.
- Failed or untrusted candidates are temporarily rejected to avoid repeated dialing when gossip keeps advertising them.
- Trusted entries with configured URLs are retried on a 10-second maintenance interval. Outbound dial slots rotate across trusted and learned peers to prevent fixed-order starvation.

## Configuration

Example trust-list shape:

```json
[
  {
    "nodeId": "<64 lowercase hex characters>",
    "publicKey": "<Ed25519 public key hex>",
    "tlsFingerprint": "<64 lowercase hex characters>",
    "url": "https://node.example:8443"
  }
]
```

Start a validator with both identity and trust list:

```sh
SNN_IDENTITY_PASSPHRASE='...' node node/cli.js --port 8443 --data ./data \
  --genesis ./net/genesis.json --validator-key ./net/validator-1.json \
  --identity ./net/node-identity.json --trust ./net/trust.json
```

Existing manually configured `--peer` entries remain supported. This feature does not remove or reinterpret them.

## Remaining limitations

- Standalone relay mode is available through `node/cli.js --mode relay`; it requires an encrypted relay identity and trust list, and deliberately does not load a validator signing key. See the standalone relay example below.
- A trusted peer's key compromise allows it to authenticate as that peer.
- Discovery is not a substitute for multi-device Internet testing, load testing, or an independent security audit.
- Automatic discovery does not solve full-chain sync limits, snapshotting, pruning, or wallet-to-node connectivity.

## Standalone relay

Create an identity that also contains an encrypted TLS private key:

```sh
SNN_IDENTITY_PASSPHRASE='...' node node/tools.js relay-identity ./net/relay-identity.json
```

Start the relay without a validator key:

```sh
SNN_IDENTITY_PASSPHRASE='...' node node/cli.js --mode relay --port 8443 \
  --data ./relay-data --genesis ./net/genesis.json \
  --identity ./net/relay-identity.json --trust ./net/trust.json \
  --peer https://validator.example:8443 --store log
```

The relay has no validator signing key and cannot propose or vote. It validates incoming certified blocks, syncs from configured peers, and forwards peer traffic. Every validator or relay that accepts inbound connections from this relay must add the relay's node ID, public key, and TLS fingerprint to its operator trust list. The relay's own trust list contains peers it may automatically discover and dial; manually configured `--peer` entries remain available.