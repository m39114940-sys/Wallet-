# Fee volume measurements

Tool: `tools/fee-volume.mjs`. Environment: local Node process, no network, no disk (filePath null). Measured values below.

## Measured results

| N | elapsed (ms) | throughput (tx/s) | heap delta (bytes) | RSS end (bytes) |
|---|---:|---:|---:|---:|
| 100 | 2.651 | 37,726 | -381,496 | 142,000,128 |
| 1,000 | 7.440 | 134,406 | 355,920 | 135,946,240 |
| 10,000 | 44.928 | 222,577 | 5,001,152 | 156,340,224 |

## Extrapolated (unmeasured)

The following figures are **unmeasured (extrapolated)**. They assume linear scaling of the local in-process loop and ignore storage, network, consensus and disk fsync costs.

| N | estimated time | estimated memory | notes |
|---|---|---|---|
| 1,000,000 | ~4.5 s (extrapolated) | ~500 MB (extrapolated) | storage and consensus dominate in practice |
| 1,000,000,000 | ~1.25 hours (extrapolated) | ~500 GB (extrapolated) | network and disk I/O dominate; not verified |

Limits: single process, no fsync, no network, no block production. Real throughput is lower.
