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

Durable nonce-lease mode is opt-in through the `LeaseMinerChainNode` subclass from `node/lease-miner-node.js`:

```js
import { LeaseMinerChainNode } from "./node/lease-miner-node.js";

const node = new LeaseMinerChainNode({ dataDir, genesis, validator, tlsIdentity });
await node.init();
node.listenExternalMiners({
  tlsOptions: minerTlsIdentity,
  port: 9443,
  leaseStorePath: "/var/lib/snn/miner-leases.jsonl",
  proposerEpoch: 0,
  leaseNonceCount: 1_000_000,
});
```

The listener is opt-in. It is rejected before node initialization, on non-hybrid chains, when another external provider is configured, or when its key and certificate are identical to the node's validator peer TLS identity.

The node owns the listener after successful startup. `await node.close()` stops mining, closes the external-miner listener, drains node work, and only then releases durable node storage. An operator-managed `externalMiningProvider` passed to the constructor remains externally managed.

## Protocol

Default mode (no `leaseStorePath`):

- `GET /job`: returns the one active short-lived job, or HTTP 204 when no job is active.
- `POST /solution`: accepts exactly `{ "jobId": "<64 lowercase hex>", "nonce": <safe non-negative integer> }`.
- The listener validates the proof, then waits for the proposer's durable single-use replay check before returning HTTP 200. If durable acceptance fails (including replay-journal capacity exhaustion), it returns an error instead of a success acknowledgement.
- HTTP `{ accepted: true, finalized: false }` means accepted into this proposer's durable local submission journal only. It is not a network-finality claim; the block remains subject to normal validator consensus, and only a committed block is finalized.
- The proposer still rebuilds and validates its own candidate block; miners cannot submit block contents, choose targets, sign, vote, stake, or enter validator committees.

Opt-in durable lease mode (`leaseStorePath` set):

- `GET /job?minerId=<64 lowercase hex>` allocates or reuses a durable nonce lease and returns the job plus `leaseId`, `nonceStart`, and `nonceCount`.
- `GET /job?minerId=<64 lowercase hex>&renew=1` allocates the next deterministic `renew` lease for that job and miner. Missing or malformed lease query data returns 400.
- `POST /solution` accepts exactly `{ "jobId": "<64 lowercase hex>", "nonce": <safe non-negative integer>, "minerId": "<64 lowercase hex>", "leaseId": "<64 lowercase hex>" }`. Legacy bodies without lease fields return 400 `MINER_LEASE_REQUIRED`.
- Submissions outside the lease nonce range, with a foreign miner/epoch/job, or after lease expiry are rejected. An accepted lease retries idempotently with the same stored terminal response; a different nonce for the same accepted lease returns 409.
- The lease journal is the sole durable acceptance record for the listener; the node uses an in-memory replay registry while lease mode is active. Only one proposer process can hold the store lock; a second proposer fails closed. If the process stops abruptly, the stale lock must be removed by an operator after inspection.
- If the durable lease commit fails, the listener returns an error and rejects pending provider work. It does not acknowledge the solution as accepted.

### Reference miner client in lease mode

Lease mode is opt-in. Without a `lease` option, `node/external-miner-client.js` keeps the legacy `/job` and two-field `/solution` behavior unchanged.

```js
import { randomBytes } from "node:crypto";
import { runExternalMiner } from "./node/external-miner-client.js";

const minerId = randomBytes(32).toString("hex"); // keep stable for a miner identity
const result = await runExternalMiner({
  url: "https://your-node.example:9443",
  lease: { minerId },
  onStatus: (status) => process.stdout.write(JSON.stringify(status) + "\n"),
});
```

- The client gets an initial lease with `GET /job?minerId=<64 hex>`, mines only inside `[nonceStart, nonceStart + nonceCount)`, and submits `{ jobId, nonce, minerId, leaseId }`.
- When the initial range is exhausted, the client requests `GET /job?minerId=<64 hex>&renew=1` and mines only the renewed range. It rejects a renewed job ID change, reuse of the same lease ID, or an overlapping range.
- The client never submits after the job or lease expiry. A server `410` or `MINING_LEASE_EXPIRED` / `JOB_EXPIRED` response stops as `MINER_LEASE_EXPIRED`. A `409` lease rejection stops as `MINER_LEASE_LOST` with the server code. Lost-lease submissions are surfaced as errors and are never retried as plain two-field submissions.
- A valid server response must include `leaseId`, `nonceStart`, and `nonceCount`. Invalid lease fields fail closed with `MINER_LEASE_INVALID`. A second exhausted lease in the same job fails closed with `MINER_LEASE_EXHAUSTED`.
- The miner ID is a pseudonymous client label, not identity, stake, or Sybil resistance. The proposer still verifies every proof.

## Security and deployment limits

- Use a dedicated miner TLS certificate and distribute its trust anchor to miners. The reference client performs normal HTTPS certificate validation; it does not disable TLS verification.
- The default bind address is loopback. Public exposure requires an explicit host choice and operator-managed network firewalling, TLS certificate rotation, and monitoring.
- Request body size, request rate, per-peer and global connection count, per-peer and total outstanding requests, bounded queue length, header size, and request timeouts are bounded. Rejections use the stable reason codes documented in `docs/security/p2p-network-protection-v1.md` and are logged through the optional `log` callback.
- This listener is a single-proposer job transport, not a decentralized job coordinator.
- Durable submission acceptance remains node-local. It does not create a cross-replica atomic replay barrier. The HTTP acknowledgement is explicitly provisional until normal validator consensus commits the resulting block; it does not prove global at-most-once inclusion by itself.
- No Genesis, consensus rules, rewards, fees, issuance, validator permissions, or Mainnet activation are changed.
