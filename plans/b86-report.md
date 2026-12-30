# B86 Report — B84 findings (P1–P6) + fee model hardening

## 1. الهدف
سدّ الثغرات المحتملة P1–P6 من تدقيق B84 وتقوية fee model (deterministic, 90/5/5 exact, maxFee validation, robust FeeOpStore.readAll) دون تغيير Genesis/economics/mainnet/خصوصية.

## 2. الملفات
- `node/phone-resource-supervisor.js` (P1)
- `node/hybrid-mining-transport.js` (P2)
- `node/fee-model-unified.js` (P3, P4, validator)
- `node/mining-p2p-service.js` (P6)
- `node/reward-claim-store.js` (P5 retained)
- `scripts/verify-fee-ops.mjs` (CLI validator)
- `docs/AUDIT-2026-12-30-b86.md`, `plans/b86-report.md`
- `CHANGELOG.md` (0.22.17), `package.json` (0.22.17)

## 3. الإصلاحات
- P1: production mode remains fail-closed; test mode requires explicit request or non-production env.
- P2: fallback jobId uses CSPRNG 32 bytes; unknown/mismatched jobs rejected.
- P3: maxFee validated (no NaN/Infinity/negative/non-integer); maxFee < sendFee rejected (`FEE_MAX_FEE_INVALID`).
- P4: FeeOpStore.readAll records corrupt lines in `loadErrors` and returns explicit result.
- P5: usedSignatures 64-hex validation on load retained.
- P6: P2P delivery errors logged and propagated to caller.
- Fee model: deterministic BigInt arithmetic; 90/5/5 exact via splitByBps; explicit remainder handling.

## 4. الاختبارات (أرقام)
- Targeted suites: b48, b26, b28, b32, b33, reward claims, b85, b86: pass.
- Full `npm test`: 2601 tests, 2597 pass, 0 fail, 4 skip, exit 0 (duration ~985s).

## 5. الثغرات المؤكدة/المحتملة
- Confirmed new: 0 (hardening).
- Potential remaining: owner decision on real-device metrics and hybrid default.

## 6. عدم كسر الميزات
- لا تغيير Genesis، لا تغيير اقتصاد mainnet، لا Mainnet، لا ميزة مالية جديدة، لا hybrid default.
- الخصوصية المخفية (shielded/SRSS/SPRE/SNN) غير ملموسة.
- لا حذف/إضعاف اختبار، لا skip، لا زيادة timeout.

## 7. فحوصات أمنية
- Fail-closed على maxFee غير صالح، corrupt fee ops, delivery errors.
- CSPRNG for fallback jobId.

## 8. التوثيق
- `docs/AUDIT-2026-12-30-b86.md`, `plans/b86-report.md`, CHANGELOG 0.22.17, docs/README.md index.

## 9. الخطوة الجاية
- Owner review of remaining decisions.
- Push branch `b86-b84-findings-and-fees` to origin (no PR).
