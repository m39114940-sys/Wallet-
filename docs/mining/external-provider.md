# External mining provider boundary

## Current integration

A proposer may be constructed with an optional `externalMiningProvider(job, { signal })` function. The provider is called from the normal `ChainNode.assemble()` path, before `Consensus.propose()` validates and signs the block.

The node:
1. Assembles and seals the candidate locally, including its transactions, evidence, timestamp, Merkle root, and optional state root.
2. Derives the required target from local chain history.
3. Creates a short-lived, immutable mining job committed to chain ID, height, parent hash, Merkle root, timestamp, target, and expiry.
4. Gives the provider only that job and an abort signal. The provider must return exactly `{ nonce }`; it cannot return a block, target, transaction list, or signature.
5. Validates the nonce through the durable node-local mining job registry and replay barrier.
6. Revalidates proof of work locally and attaches it to the original candidate.
7. Continues through the existing proposer validation, durable proposal-intent record, validator signature, and consensus gossip.

If the optional provider fails, returns malformed work, or times out, the node falls back to its existing local cooperative miner. If the node stops, the provider receives cancellation.

## Security boundaries

- The provider does not receive validator keys or validator TLS credentials.
- A miner cannot choose the target or alter any candidate-block field.
- A miner cannot sign proposals, vote, stake, join a committee, or submit a block directly to consensus.
- Existing validator mTLS is unchanged.
- No central mining coordinator is required by this adapter contract: each proposer node can attach its own provider implementation.
- No Genesis, consensus, reward, fee, issuance, or Mainnet parameter changes are made.

## Standalone HTTPS transport now available

`node/external-miner-https-transport.js` provides an optional, separately operated HTTPS listener for phone or server miners. It is a transport adapter for one proposer process, not a central coordinator. Each participating proposer can host its own listener.

The operator creates a dedicated TLS key/certificate for this listener and passes the transport's `provider` function to `ChainNode`:

```js
import { ChainNode } from "./node/node.js";
import { ExternalMinerHttpsTransport } from "./node/external-miner-https-transport.js";

const minerTransport = new ExternalMinerHttpsTransport({
  tlsOptions: { key: minerTlsKey, cert: minerTlsCertificate },
});
const node = new ChainNode({
  dataDir,
  genesis,
  validator,
  tlsIdentity: validatorTlsIdentity,
  externalMiningProvider: minerTransport.provider,
});
await node.init();
minerTransport.listen({ host: "0.0.0.0", port: 9443 });
node.start();

// During orderly shutdown:
await node.close();
await minerTransport.close();
```

The HTTPS listener is independent of `createHttpServer()` and its validator mTLS. It does not request client certificates and must use a distinct TLS identity; do not reuse validator private keys or client certificates. Deploy a normally trusted HTTPS certificate for miners. The self-signed helper certificates used by tests are not production trust configuration.

### HTTP contract

- `GET /job`: returns the current immutable, short-lived job, or HTTP 204 when no job is active.
- `POST /solution`: accepts exactly `{"jobId":"<64 lowercase hex>","nonce":123}`. It never accepts a block, target, transaction, signature, or validator identity.
- The transport checks the proof against the target in the active job before resolving the provider. Invalid proofs do not consume the job, allowing a valid miner to submit later.
- A successful response means the transport accepted a valid nonce for its current job; the proposer still runs its durable replay registry, rechecks the target, attaches work to its unchanged candidate, and runs normal consensus validation.
- Job cancellation and transport shutdown reject pending provider work. Expiry and stale-job checks are enforced at the transport and again by the proposer registry.
- Request bodies are capped at 1 KiB; headers, request duration, concurrent connections (default 1,000, configurable), and per-source-address request rates are bounded.

This first transport is intentionally anonymous and public. Per-IP rate limiting is an abuse throttle, **not** strong client identity or Sybil resistance: miners behind shared NAT may share limits, and an attacker with many source addresses can evade per-IP quotas. Operators should place the listener behind their own network-level DDoS controls where available, without making a central service mandatory. A later protocol revision needs a privacy-conscious optional miner identity/quotas design and cross-node job coordination before claiming global single-use acceptance.

The listener is opt-in and is not started automatically by `ChainNode.start()`; the operator must explicitly configure its separate certificate, port, firewall, and shutdown lifecycle. No Genesis, consensus, reward, fee, issuance, or Mainnet parameter is changed.

### Reference miner client

`node/external-miner-client.js` provides a Node.js reference worker for servers and Node-capable devices. It uses normal HTTPS certificate verification, validates the job commitment, mines cooperatively in bounded event-loop slices, and submits only the nonce:

```js
import { runExternalMiner } from "./node/external-miner-client.js";

const controller = new AbortController();
const result = await runExternalMiner({
  url: "https://your-node.example:9443",
  signal: controller.signal,
  pollIntervalMs: 2_000,
  workerId: 0,
  workerCount: 4,
  onStatus: (status) => process.stdout.write(JSON.stringify(status) + "\n"),
});
```

The reference client supports deterministic nonce partitioning for multiple workers mining the same job: assign each worker a unique `workerId` in `[0, workerCount)` and the same `workerCount`. Worker 0 searches nonces congruent to 0, worker 1 searches nonces congruent to 1, and so on; each worker advances by `workerCount`, so their search lanes do not overlap. Keep workerCount fixed for the lifetime of a job and do not run two processes with the same workerId. The default is one worker (`workerId: 0, workerCount: 1`). The wire protocol is plain HTTPS/JSON, so an Android application or another language can implement the same two endpoints without running Node.js. The proof-of-work preimage is the protocol's canonical JSON header with domain `snn-pow-v1`, chain ID, height, parent hash, Merkle root, timestamp, target and nonce; the hash is double SHA-256 and is compared as a big-endian integer with the target. A client must stop when the job expires or is replaced, and must never reuse a solution on a different job. The Node reference client is covered by an end-to-end HTTPS test; Android-specific battery, thermal, and device compatibility testing has not yet been performed.

### Reference client lease mode

The reference client supports the durable lease protocol as an explicit option. The default stays the legacy non-leased protocol:

```js
const result = await runExternalMiner({
  url: "https://your-node.example:9443",
  lease: { minerId }, // 64 lowercase hex; keep stable per miner
});
```

In lease mode the client acquires a lease from `GET /job?minerId=...`, mines only its assigned nonce range, and submits `{ jobId, nonce, minerId, leaseId }`. If the initial range is exhausted, it asks for `renew=1` and mines the next range. Expired work is never submitted. A server rejection for an expired lease (`410`) fails with `MINER_LEASE_EXPIRED`. A rejected or lost lease (`409`) fails with `MINER_LEASE_LOST` and the server code. The client does not retry a lost-lease submission as a plain two-field submission. The miner ID is only a pseudonymous label; it gives no stake or Sybil protection.


## Remaining transport limitations

The standalone listener implements the initial public job/solution transport, but it does not authenticate miner identities. Per-IP rate limits do not provide Sybil resistance, and there is no global job ownership or cross-replica replay coordination. Production deployment still requires an operator-managed TLS certificate, firewall policy, and independent abuse controls.

The durable replay store is node-local. It does not provide global at-most-once acceptance across independent proposer replicas. Operators may opt into the durable nonce lease store (`LeaseMinerChainNode.listenExternalMiners({ leaseStorePath, ... })` from `node/lease-miner-node.js`, with `GET /job?minerId=...` / leased `POST /solution`); it is single-writer, fails closed on lock conflict, and does not add cross-node coordination. The proposer/consensus lifecycle and job expiry prevent stale candidate use on this node, but a future multi-node mining protocol needs an explicit distributed job ownership/acceptance rule.

## Provider contract

```js
async function externalMiningProvider(job, { signal }) {
  // Compute proof of work using job.chainId, job.height, job.parentHash,
  // job.merkleRoot, job.timestamp and job.target.
  // Stop work when signal.aborted becomes true.
  return { nonce: safeNonNegativeInteger };
}
```

The returned object must contain only the `nonce` field. The provider must not treat a job as authority to propose a block.
