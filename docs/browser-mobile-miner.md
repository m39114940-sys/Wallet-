# Browser/mobile external miner compatibility

**Status:** Browser-side PoW v1 reference worker. It does not change consensus, Genesis, rewards, or network activation.

## Why this exists

The existing reference external miner is a Node.js client. This adds a dependency-free browser implementation for phones and desktops that support Web Workers, Web Crypto SHA-256, BigInt, Fetch, and module workers.

## Files

- `miner/browser-pow.js`: Web Crypto implementation of the exact `snn-pow-v1` canonical header and double-SHA-256 calculation, plus mining-job commitment validation.
- `miner/browser-miner-worker.js`: background worker that polls jobs, searches bounded nonce ranges, submits a verified nonce together with its assigned lease identity, and reports progress.
- `tests/browser-miner-compat.test.js`: cross-checks browser hashing and nonce results against the Node reference.

## Hosting and compatibility

The dedicated external-miner HTTPS listener now serves the mobile page and assets from the same origin as its mining API. After the node has completed `await node.init()`, the operator explicitly starts the listener with `node.listenExternalMiners(...)`; then open `https://<miner-host>:<port>/` in the phone browser. The listener remains opt-in, requires a dedicated miner TLS certificate, and is separate from validator peer mTLS.

The worker deliberately rejects cross-origin endpoints: this avoids wildcard CORS and keeps the browser's normal TLS certificate validation. No TLS verification is disabled and no custom CA bypass is supported. Use a certificate trusted by the device browser.

The worker is a module worker. A custom host page can also start it with:

```js
const worker = new Worker("/browser-miner-worker.js", { type: "module" });
worker.onmessage = ({ data }) => console.log(data);
worker.postMessage({
  type: "start",
  baseUrl: location.origin,
  pollIntervalMs: 2000,
  maxAttempts: 100000,
  chunkSize: 128,
});
```

Stop it with `worker.postMessage({ type: "stop" })` or `worker.terminate()`.

The worker uses bounded request timeouts and exponential backoff for temporary polling failures. If a solution POST times out or returns a server error, it retries only the exact same `{jobId, nonce}` submission. The HTTPS transport keeps a bounded in-memory idempotency record so the same accepted solution receives the same acknowledgement while that server process remains alive; a different nonce for the completed job is rejected.

Older browsers without Web Crypto SHA-256, BigInt, Fetch, or module workers are rejected rather than silently using a different hash. Android 9 device/browser combinations must be tested on the actual handset; OS version alone does not guarantee browser API support.

## Device compatibility and adaptive limits

The page requires HTTPS/secure-context availability, Web Crypto SHA-256, BigInt, Web Workers, and Fetch. It displays the browser-reported platform family, but does not gate by an OS version string because that value is often missing or unreliable. It reports whether IndexedDB is available; IndexedDB is optional for mining but required for best-effort interruption recovery. It reads hardwareConcurrency, the coarse deviceMemory hint, save-data/network hints, and (when the browser exposes it) Battery Status. These are estimates, not a benchmark: browsers may hide or round CPU/RAM values, and battery reporting is not supported everywhere.

The page selects conservative work batches for low-capability devices and uses one worker only. It also reports measured hashes per second from the actual mining loop; this is a live estimate, not a guaranteed sustained rate. It stops at 10% battery when the Battery Status API is available and the device is not charging. It does not request camera, microphone, location, contacts, notifications, or other unrelated permissions. Mining needs a trusted HTTPS origin; browser/OS compatibility is determined by required APIs rather than trusting a user-agent OS-version string. There is no standard browser API for reliable CPU temperature, thermal throttling, or exact battery health, so users must stop if the device becomes hot.

## Multiple phones and external miners

Each browser tab supplies a random per-tab miner ID. The proposer returns a one-million-nonce lease with a distinct range for each ID; repeated polls reuse the same lease, and an exhausted range can be renewed without overlapping another active lease. The reference Node.js external miner also requests and submits against a lease. The server rejects lease-aware submissions whose nonce is outside the assigned range.

This reduces accidental duplicate work among cooperating devices. It is not Sybil protection or proof of device identity: miner IDs can be copied or regenerated, and malicious clients can bypass client-side scheduling. The server remains responsible for proof verification. Lease state is in memory and is lost on proposer restart. The current transport is still a single-proposer scheduler, not a globally distributed pool coordinator. Polling is rate-limited by the pseudonymous miner ID, while solution submissions and static assets retain IP-based limits; many phones behind one carrier NAT can still share those latter limits.

## Interruption recovery

The browser worker stores its next nonce checkpoint in IndexedDB after completed chunks. Before submitting a found proof, it stores the exact pending nonce and hash. If the tab reloads while the same job is still active and the browser retains site data, the worker can resume the saved range or retry the same pending solution. The HTTPS transport remembers accepted job/nonce pairs in a bounded in-memory idempotency cache, so repeating the exact POST while that server process is alive returns the original acceptance rather than accepting it twice.

This is best-effort recovery, not durable cross-restart recovery. Browser storage can be cleared or evicted, private browsing may restrict it, and the server's idempotency cache is currently in memory. If the server restarts after accepting a proof but before the miner receives the response, the outcome can remain unknown. An expired pending proof is retained for review and blocks the worker from silently starting a new job. The client must not invent a new nonce or claim a reward in that case.

## Performance and power

Web Crypto is asynchronous and runs in a worker so the page's main thread remains responsive. It is not equivalent in speed or energy use to native Node.js hashing or specialized mining hardware. Small phones may produce very low hashrate, heat up, throttle, or drain battery. Keep work ranges bounded and allow the operator/user to stop the worker. Do not advertise phone mining as profitable or as a way to earn guaranteed rewards.

## Security boundaries

- The server remains authoritative: it verifies every submitted nonce against the active job and expected target.
- A miner receives no validator key, voting rights, stake, or block-approval authority.
- HTTP acceptance is local durable submission acceptance only; it is not network finality or a reward.
- This is PoW v1 compatibility only. It does not enable PoW on the current non-PoW Testnet and does not activate PoW commitment v2.
