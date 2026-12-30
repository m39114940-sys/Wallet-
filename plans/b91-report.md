# B91 Report — واجهة قراءة لـmetrics + تدقيق وزن share

## 1. الهدف
واجهة قراءة metrics التعدين + تدقيق وزن share.

## 2. الملفات
- `node/jsonrpc.js`
- `node/reward-security.js`
- `node/mining-evidence-store.js`
- `node/hybrid-mining-transport.js`
- `node/mining-p2p-service.js`
- `tests/security/b91-mining-metrics-endpoint.test.js`

## 3. الإصلاحات
- `snn_miningMetrics` endpoint, rate limit, size cap, no secrets.
- `auditShareWeight` + aliases, integrated into hybrid.

## 4. الاختبارات (أرقام)
- B91 targeted: 8/8 pass.
- Full npm test: 2640 tests, 2636 pass, 0 fail, 4 skip.

## 5. الثغرات
- Confirmed: read endpoint + weight audit. Potential: rate limit non-persistent.

## 6. عدم كسر الميزات
- لا تغيير Genesis/economics/mainnet. Shielded untouched.

## 7. فحوصات أمنية
- read-only, rate limit, size cap, no sensitive data, unavailable/disabled errors.

## 8. التوثيق
- Audit + report + CHANGELOG 0.22.22 + README.

## 9. الخطوة الجاية
- قرار المالك: production defaults.