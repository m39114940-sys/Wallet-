# B27 — Phone Resource Management and Full Stress Stage

## Policy table

| Limit | Field | Behaviour |
|---|---|---|
| Max CPU share | `maxCpuShare` | Stop all workers when CPU load is above the limit. |
| Minimum free memory | `minFreeMemoryBytes` | Stop all workers when free memory is below the limit. |
| Thermal stop | `thermalStopState` | Stop all workers at or above this thermal state (`normal`, `warm`, `hot`, `critical`). |
| Low battery | `minBatteryLevel` | Stop unless charging, when `chargingExemptsBattery` is true. |
| Weak device | `weakCpuCount`, `reducedMaxWorkers` | Reduce the worker count on devices with few CPUs. |
| Worker count | `maxWorkers` | Never start more than this many workers. |

## Stop and refusal codes

- `PHONE_RESOURCE_POLICY_INVALID`
- `PHONE_RESOURCE_ADAPTER_INVALID`
- `PHONE_RESOURCE_RESOURCE_INVALID`
- `PHONE_RESOURCE_STOP_CPU`
- `PHONE_RESOURCE_STOP_MEMORY`
- `PHONE_RESOURCE_STOP_THERMAL`
- `PHONE_RESOURCE_STOP_BATTERY`
- `PHONE_RESOURCE_MAX_WORKERS`
- `PHONE_RESOURCE_WORKER_INVALID`
- `PHONE_RESOURCE_WORKER_DUPLICATE`
- `PHONE_RESOURCE_WORKER_NOT_FOUND`
- `PHONE_RESOURCE_WORKER_START_FAILED`
- `PHONE_RESOURCE_CHECKPOINT_INVALID`
- `PHONE_RESOURCE_CHECKPOINT_MISSING`
- `PHONE_RESOURCE_PAUSED`

## Worker supervisor

`MiningWorkerSupervisor` is the only place a worker starts or stops. It tracks active workers, enforces the policy before start, stops workers when the policy fails, pauses a worker with a checkpoint, and resumes from that checkpoint.

## Android adapter contract

`AndroidDeviceResourceAdapter` reads four values from an injected bridge:

- `bridge.getMemory()` returns `{ availableBytes, totalBytes?, cpuCount? }`.
- `bridge.getCpuLoad()` returns a number from 0 to 1, or `{ load }` / `{ value }`.
- `bridge.getBattery()` returns `{ level, charging }` (level from 0 to 1).
- `bridge.getThermal()` returns `"normal"`, `"warm"`, `"hot"`, `"critical"`, or `{ state }` / `{ thermalState }`.

The adapter is testable in CI with a fake bridge.

## Resume rules

A checkpoint stores:

- `jobId`
- `nonceRange.start`, `nonceRange.count`, `nonceRange.consumed`
- `nextNonce` (start + consumed)
- `lastShare`
- `savedAt`

On pause, the supervisor saves the checkpoint and stops the worker. On resume, it returns the same checkpoint and starts the worker again. This avoids a repeated share and keeps the consumed nonce range.

## Stress measurements

`tests/b27-stress.test.js` runs 2, 10, 50 and 100 simulated nodes over `HybridPeerTransport`. It records jobs issued, shares sent, shares accepted, acceptance rate, mean and p95 time to accept, CPU time per node, heap used, and recovery time for a node that drops for 10 seconds and rejoins. It asserts invariants only.

### Measured on this machine (not CI)

Machine: hostname `sngmk4yjpb`, Linux 4.19.0-gvisor x86_64, Node.js runtime used by `npm test`.


- 2 nodes: jobsIssued 2, sharesSent 2, sharesAccepted 2, acceptanceRate 100.00%, meanTimeToAccept 0.166 ms, p95 0.321 ms, cpuMsPerNode 0.000, heapUsed 9008928 bytes, recovery 0.010 ms
- 10 nodes: jobsIssued 10, sharesSent 10, sharesAccepted 10, acceptanceRate 100.00%, meanTimeToAccept 0.019 ms, p95 0.061 ms, cpuMsPerNode 0.000, heapUsed 9193096 bytes, recovery 0.006 ms
- 50 nodes: jobsIssued 50, sharesSent 50, sharesAccepted 50, acceptanceRate 100.00%, meanTimeToAccept 0.003 ms, p95 0.007 ms, cpuMsPerNode 0.000, heapUsed 9666576 bytes, recovery 0.004 ms
- 100 nodes: jobsIssued 100, sharesSent 100, sharesAccepted 100, acceptanceRate 100.00%, meanTimeToAccept 100.012 ms, p95 0.009 ms, cpuMsPerNode 0.100, heapUsed 10689816 bytes, recovery 10000.764 ms

The 100-node mean and recovery include the 10-second drop.

## Still open

- Real Android device adapters on real phones.
- Real device fleet validation.
