# قياسات الأداء — المرحلة 9

## النتائج (من docs/evidence/stage9-bench.json)

| المقياس | الوسيط | الأدنى | الأعلى | عينات |
|---|---|---|---|---|
| submit mempool (ms) | 0.461 | 0.349 | 3.726 | 200 |
| mempool throughput (tx/s) | 537.355 | — | — | — |
| block import + state-root (ms) | 43.602 | 2.599 | 99.472 | 200 |
| VRF prove (ms) | 26.16 | 24.142 | 54.104 | 50 |
| VRF verify (ms) | 10.452 | 9.639 | 17.537 | 50 |
| DHT lookup (ms) | 0.545 | 0.42 | 1.006 | 20 |

## حدود (bounds)

- نمو الذاكرة over N tx: ~9.9 MB (محدود).
- mempool respects limit: true (200 tx، 79,290 bytes من 8,388,608).
- rate limiter holds under burst: true (4 accepted، 16 rejected من 20).

## ما شُمل

- throughput/latency through mempool (real ChainNode).
- block import + state-root (real applyCommitted).
- VRF prove/verify (real consensus/vrf).
- DHT lookup hops على 50-node simulated network (real DHT).
- bounds checks: memory growth، mempool limits، rate limiters.

## ما لم يُشمل

- consensus round time على شبكة حقيقية (محلي فقط).
- EVM execution، disk throughput production.
- Mainnet capacity claims.

## الأدلة

- `docs/evidence/stage9-bench.json`.
- اختبار smoke: `tests/bench-smoke.test.js` (<30s).
