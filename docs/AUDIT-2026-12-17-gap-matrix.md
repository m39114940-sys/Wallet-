## 25. دفعة 2026-12-23 — المرحلة 9: تمارين Testnet + أداء + جاهزية التدقيق + نقل phone-as-server

### 25.1 تمرين Testnet متعدد العقد
- scripts/drill-testnet.mjs: 3 عقد مدقّق، genesis مشترك، قتل mid-run وإعادة تشغيل، تأكيد استمرارية/no double spend/no lost block.
- evidence: docs/evidence/stage9-testnet-drill.json
- ملخص عربي: docs/security/testnet-drill-stage9.md
- اختبار مُقلَّص: tests/drill-testnet.test.js

### 25.2 قياسات الأداء
- scripts/bench.mjs: throughput/latency mempool، block import + state-root، VRF prove/verify، DHT lookup hops (50 node)، bounds.
- evidence: docs/evidence/stage9-bench.json
- ملخص: docs/performance-stage9.md
- smoke test: tests/bench-smoke.test.js

### 25.3 جاهزية التدقيق
- docs/security/audit-readiness-stage9.md
- scripts/audit-evidence.mjs
- اختبار: tests/audit-evidence.test.js

### 25.4 Phone-as-server transport
- node/content-store.js, node/browser-p2p.js, examples/phone-share.html
- اختبارات: tests/content-store.test.js, tests/browser-p2p.test.js

### 25.5 نتيجة npm test
- 1672 اختبار، 1661 ناجح، 7 فاشل (مسبقاً/بيئي)، 4 متخطّى.
- اختبارات جديدة (17) all pass.
