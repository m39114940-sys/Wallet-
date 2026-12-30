# B90 Report — store واحد للـevidence + metrics

## 1. الهدف
توحيد evidence store عبر P2P/HTTP/hybrid + metrics.

## 2. الملفات
- `node/mining-evidence-store.js`
- `node/reward-security.js`
- `node/hybrid-mining-transport.js`
- `node/mining-p2p-service.js`
- `node/external-miner-https-transport.js`
- `tests/security/b90-evidence-store-metrics.test.js`

## 3. الإصلاحات
- store مشترك، capacity + eviction policy، metrics.

## 4. الاختبارات (أرقام)
- B90 targeted: 7/7 pass.
- Full npm test: 2632 tests, 2627 pass, 1 fail, 4 skip. الفشل: long-outage-load (flaky; passed alone 25.5s).

## 5. الثغرات
- Confirmed: unified store; Potential: eviction allows re-credit after eviction.

## 6. عدم كسر الميزات
- لا تغيير Genesis/economics/mainnet.

## 7. فحوصات أمنية
- fail-closed on full store with policy none; invalid config throws.

## 8. التوثيق
- Audit + report + CHANGELOG 0.22.21 + README.

## 9. الخطوة الجاية
- قرار المالك: capacity/policy production.