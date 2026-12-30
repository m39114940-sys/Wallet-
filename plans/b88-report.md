# B88 Report — إزالة مسار منسق node-local lease من مسار التعدين

## 1. الهدف
إزالة الاعتماد على منسق lease محلي (node-local) في مسار التعدين، مع بقاء التعدين الشرعي (proof/solution-based job selection) وإضافة مقاومة sybil وتكرار job/share، واختبار anti-cheat لـ5 عقد.

## 2. الملفات
- `node/mining-p2p-service.js` (duplicate job/solution, identity limits, job selection)
- `node/hybrid-mining-transport.js` (per-peer identity limits)
- `node/external-miner-https-transport.js` (disable auto coordinator, fail-closed)
- `node/p2p-mining-messages.js` (documented constants)
- `tests/security/b88-no-local-lease.test.js`
- `docs/AUDIT-2026-12-30-b88.md`, `plans/b88-report.md`
- `CHANGELOG.md` (0.22.19), `package.json` (0.22.19), `docs/README.md`

## 3. الإصلاحات
- Duplicate broadcast job rejected (`MINING_JOB_DUPLICATE`), not counted twice.
- Duplicate solution rejected (`MINING_SOLUTION_DUPLICATE`).
- Per-peer miner identity limits (default 8, documented) in transport and P2P service.
- Job selection by proof/solution, not highest work (`selectMiningJob` + aliases).
- Node-local lease coordinator can be disabled; lease mode fails closed with `MINING_NODE_LOCAL_LEASE_DISABLED`.

## 4. الاختبارات (أرقام)
- B88 targeted: 7 tests, 7 pass, 0 fail.
- Full `npm test`: 2619 tests, 2615 pass, 0 fail, 4 skip, exit 0 (~936s).

## 5. الثغرات المؤكدة/المحتملة
- Confirmed: duplicate broadcast acceptance, auto-created local coordinator, missing per-peer identity limits — addressed.
- Potential remaining: legacy coordinator availability (opt-in), mTLS default off, owner decisions.

## 6. عدم كسر الميزات
- لا تغيير Genesis، لا تغيير اقتصاد mainnet، لا Mainnet، لا ميزة مالية جديدة، لا hybrid default.
- الخصوصية المخفية غير ملموسة.
- لا حذف/إضعاف اختبار، لا skip، لا زيادة timeout.

## 7. فحوصات أمنية
- Fail-closed on duplicate job/solution, sybil identity overflow, disabled local coordinator.
- Proof/solution-based job selection.
- Named errors and logging on rejection.

## 8. التوثيق
- `docs/AUDIT-2026-12-30-b88.md`, `plans/b88-report.md`, CHANGELOG 0.22.19, docs/README.md index.

## 9. الخطوة الجاية
- Owner review of remaining decisions.
- Push branch `b88-no-local-lease` to origin (no PR).