# قياسات الأداء — المرحلة 9

## النتائج (من docs/evidence/stage9-bench.json)

| المقياس | الوسيط | الأدنى | الأعلى | عينات |
|---|---|---|---|---|
| submit mempool (ms) | 0.109 | 0.100 | 1.330 | 200 |
| mempool throughput (tx/s) | 9172.208 | — | — | — |
| block import + state-root (ms) | 9.518 | 0.677 | 21.741 | 200 |
| VRF prove (ms) | 11.169 | 10.345 | 20.366 | 50 |
| VRF verify (ms) | 4.455 | 4.172 | 5.387 | 50 |
| VRF select (prove + verify) (ms) | 15.646 | 14.405 | 18.597 | 50 |
| DHT lookup (ms) | 0.00017 | 0.00014 | 0.02357 | 50 |
| DHT result size (nodes) | 20 | 20 | 20 | 50 |

## حدود (bounds)

- نمو الذاكرة over N tx: محسوب ومحفوظ فـ`memory_growth_bytes` (محدود).
- mempool respects limit: true (الحد 8,388,608 bytes؛ واختبار حد صغير 4,096 bytes كيرفض فوقه).
- rate limiter holds under burst: true (4 accepted، 16 rejected من 20).

## ما شُمل

- throughput/latency through mempool (real ChainNode).
- block import + state-root (real applyCommitted).
- VRF prove/verify (real consensus/vrf).
- DHT lookup hops على 50-node simulated network (real DHT)، n=50.
- bounds checks: memory growth، mempool limits، rate limiters.

## ما لم يُشمل

- consensus round time على شبكة حقيقية (محلي فقط).
- EVM execution، disk throughput production.
- Mainnet capacity claims.

## الأدلة

- `docs/evidence/stage9-bench.json` (مُولَّد بـ`node scripts/bench.mjs 200 50 50`).
- اختبار smoke: `tests/bench-smoke.test.js` (<30s).
