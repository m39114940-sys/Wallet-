# Node-managed external miner HTTPS listener

External miners are deliberately separate from validator peer transport and validator signing.

## Enablement

After a `ChainNode` has completed `await node.init()`, an operator may explicitly call:

```js
const server = node.listenExternalMiners({
  tlsOptions: minerTlsIdentity, // dedicated key/certificate; do not reuse validator peer mTLS
  port: 9443,
  host: "0.0.0.0",             // default is loopback (127.0.0.1)
  burst: 30,
  refillPerSecond: 10,
  maxBuckets: 10_000,
  maxConnections: 1_000,
});
```

The listener is opt-in. It is rejected before node initialization, on non-hybrid chains, when another external provider is configured, or when its key and certificate are identical to the node's validator peer TLS identity.

The node owns the listener after successful startup. `await node.close()` stops mining, closes the external-miner listener, drains node work, and only then releases durable node storage. An operator-managed `externalMiningProvider` passed to the constructor remains externally managed.

## Protocol

- `GET /` and the allowlisted `/browser-miner.*` assets: serve the optional same-origin browser/mobile miner page and its Web Worker; these files are read from fixed repository paths, never from a caller-supplied filesystem path.
- `GET /job`: returns the one active short-lived job, or HTTP 204 when no job is active.
- `POST /solution`: accepts exactly `{ "jobId": "<64 lowercase hex>", "nonce": <safe non-negative integer> }`.
- The listener validates the proof, then waits for the proposer's durable single-use replay check before returning HTTP 200. If durable acceptance fails (including replay-journal capacity exhaustion), it returns an error instead of a success acknowledgement.
- HTTP `{ accepted: true, finalized: false }` means accepted into this proposer's durable local submission journal only. It is not a network-finality claim; the block remains subject to normal validator consensus, and only a committed block is finalized.
- The proposer still rebuilds and validates its own candidate block; miners cannot submit block contents, choose targets, sign, vote, stake, or enter validator committees.

## Security and deployment limits

- Use a dedicated miner TLS certificate and distribute its trust anchor to miners. The reference client performs normal HTTPS certificate validation; it does not disable TLS verification.
- The default bind address is loopback. Public exposure requires an explicit host choice and operator-managed network firewalling, TLS certificate rotation, and monitoring.
- Request body size, request rate, connection count, header size, and request timeouts are bounded.
- This listener is a single-proposer job transport, not a decentralized job coordinator.
- Durable submission acceptance remains node-local. It does not create a cross-replica atomic replay barrier. The HTTP acknowledgement is explicitly provisional until normal validator consensus commits the resulting block; it does not prove global at-most-once inclusion by itself.
- No Genesis, consensus rules, rewards, fees, issuance, validator permissions, or Mainnet activation are changed.
