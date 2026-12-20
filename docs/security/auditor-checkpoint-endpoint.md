# Auditor checkpoint endpoint (passive phase)

**Status:** Testnet-oriented, read-only integration prototype. Not a consensus change and not an anti-rollback root.

## Purpose

Reuse the existing SmartNode auditor/validator nodes and their existing pinned mutual-TLS peer network. Do not create a separate phone network, peer registry, enrollment flow, or voting committee.

An already-running auditor exposes:

```http
GET /audit/checkpoint
```

The response contains:
- protocol version and checkpoint kind;
- chain ID and Genesis block hash;
- accepted local tip height and block hash;
- predecessor block hash;
- the exact tip block, including its existing consensus certificate;
- a source label identifying this as the node's locally accepted chain view.

The endpoint is read-only. It does not create signatures, votes, authority receipts, or a new quorum. It does not accept checkpoint writes from clients. It is served by the same HTTPS/mTLS node server and inherits its existing request rate limiting.

## Verification requirements for consumers

A response is untrusted network data even when fetched from a known peer. A consumer must:
1. check chain ID and Genesis hash against its configured network;
2. verify the included block hash and predecessor relationship;
3. verify the block's consensus certificate against the validator set and consensus rules;
4. compare the checkpoint with its own independently verified chain and other existing trusted peers;
5. treat conflicting valid checkpoints at the same height as an incident, not choose the highest number blindly.

The endpoint currently transports the accepted tip and certificate; it does not itself perform multi-peer quorum comparison or prove that the reported tip is globally freshest. The source label is descriptive, not a cryptographic attestation.

## Device scope

This feature benefits devices that already run an audit-capable SmartNode node. A wallet-only phone that does not run the node/auditor software does not automatically become a checkpoint auditor. A later lightweight-client integration would need its own proof-verification and resource model; it must not be represented as implemented here.

## Safety boundary

- No validator membership, consensus voting, proposer selection, VRF, signer authorization, Witness quorum, Genesis, token, or Mainnet behavior is changed.
- No checkpoint is treated as a durable high-water anchor solely because several peers repeat it.
- Local backups and device storage can roll back. Freshness and rollback resistance still require a reviewed multi-peer evidence protocol and independent monotonic persistence before signer integration.
- This prototype is not permission to enable a new committee or bypass the existing Witness v2 gates.
