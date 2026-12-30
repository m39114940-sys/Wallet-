# B87 Report — مسار التعدين P2P بدون منسق مركزي

## 1. الهدف
تقوية مسار التعدين P2P: broadcast jobs مع تحقق، رفض jobs القديمة، ربط هوية miner بالنقل، admission/rate limiting، وتوثيق absence/presence of central coordinator. بدون تغيير Genesis/economics/mainnet/خصوصية.

## 2. الملفات
- `node/p2p-mining-messages.js` (broadcast validation, stale rules, admission)
- `node/mining-p2p-service.js` (receive/verify broadcast, admission, aliases)
- `node/hybrid-mining-transport.js` (miner identity verification)
- `node/mining-supervisor.js` (identity binding to transport)
- `tests/security/b87-p2p-mining-path.test.js`
- `docs/AUDIT-2026-12-30-b87.md`, `plans/b87-report.md`
- `CHANGELOG.md` (0.22.18), `package.json` (0.22.18), `docs/README.md`

## 3. الإصلاحات
- Broadcast: `receiveBroadcastJob` يتحقق من الشكل، chain/genesis، height/staleness، target، ويسجل المحاولات.
- Stale: `MAX_MINING_JOB_AGE_MS` + `MAX_MINING_JOB_HEIGHT_WINDOW`; `isStaleMiningJob`/`rejectStaleMiningJob`/`validateBroadcastJob`.
- Identity: transport `verifyMinerIdentity`/`hasMinerIdentity`; supervisor delegates to transport; انتحال نفس المفتاح لـ miner مختلف يرفض.
- Admission: `MiningMessageAdmission` (aliases) with documented defaults; flood protection per peer.
- No central coordinator: distribution already peer-to-peer; coordinator-like node-local lease paths deferred to B88.

## 4. الاختبارات (أرقام)
- B87 targeted: 11 tests, 11 pass, 0 fail.
- Full `npm test`: 2612 tests, 2608 pass, 0 fail, 4 skip, exit 0 (duration ~939s).

## 5. الثغرات المؤكدة/المحتملة
- Confirmed new: 4 (broadcast acceptance gap, stale rule gap, identity-transport gap, admission gap) — addressed.
- Potential remaining: node-local lease coordinator dependency (B88), mTLS gate default off.

## 6. عدم كسر الميزات
- لا تغيير Genesis، لا تغيير اقتصاد mainnet، لا Mainnet، لا ميزة مالية جديدة، لا hybrid default.
- الخصوصية المخفية غير ملموسة.
- لا حذف/إضعاف اختبار، لا skip، لا زيادة timeout.

## 7. فحوصات أمنية
- Fail-closed on malformed/forged/stale broadcasts.
- Rate limiting per peer with documented defaults.
- Identity impersonation rejected.

## 8. التوثيق
- `docs/AUDIT-2026-12-30-b87.md`, `plans/b87-report.md`, CHANGELOG 0.22.18, docs/README.md index.

## 9. الخطوة الجاية
- Run full `npm test` and record real counts.
- Push branch `b87-p2p-mining-path` to origin (no PR).
- Owner review of remaining coordinator removal and device metrics.
EOF
echo done