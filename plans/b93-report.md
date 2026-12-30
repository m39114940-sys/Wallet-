# B93 Report — مقاومة الحمل والـflood

## 1. الهدف
backpressure + حدود ذاكرة لمسارات التعدين.

## 2. الملفات
- `node/mining-p2p-service.js`
- `node/external-miner-https-transport.js`
- `scripts/bench-mining-load.mjs`
- `tests/security/b93-mining-load-backpressure.test.js`

## 3. الإصلاحات
- P2P per-peer/global budgets, queue capacity check, metrics.
- HTTP Retry-After on 429/503.
- Load harness.

## 4. الاختبارات (أرقام)
- B93 targeted: 7/7 pass.
- Full npm test: 2655 tests, 2651 pass, 0 fail, 4 skip.
- Load harness sample: peers=1, rate=50, payload=64, duration=1000ms → accepted=51, rejected=3614713, throughput=51.00, maxQueueLength=51, memoryPeakRssBytes=143421440.

## 5. الثغرات
- Confirmed: P2P flood/backpressure. Potential: production thresholds.

## 6. عدم كسر الميزات
- No Genesis/economics/mainnet changes; shielded untouched.

## 7. فحوصات أمنية
- fail-closed on quota/cooldown; memory bounded.

## 8. التوثيق
- Audit + report + CHANGELOG 0.22.24 + README.

## 9. الخطوة الجاية
- قرار المالك: production thresholds.