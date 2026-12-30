# B85 Report — mining reward pipeline hardening + economy invariants

## 1. الهدف
تقوية مسار مكافآت التعدين (atomic settlement, idempotency, replay prevention, strict miner identity & finality) وإضافة ثوابت اقتصاد SNN (supply cap, mining budget, halving, fee split, issuance) كفحوصات في مسار تطبيق البلوك.

## 2. الملفات
- `node/reward-claim-store.js` (hardened)
- `node/mining-supervisor.js` (miner identity checks)
- `node/p2p-mining-messages.js` (miner identity helper)
- `chain/ledger-invariants.js` (economy invariants + aliases)
- `chain/core.js` (wiring assertEconomyInvariants into applyBlock)
- `tests/security/b85-mining-economy.test.js` (14 tests)
- `docs/AUDIT-2026-12-30-b85.md`
- `docs/README.md` (index entry)
- `CHANGELOG.md` (0.22.16)
- `package.json` (0.22.16)

## 3. الإصلاحات
- Atomic write with read-back verification before rename.
- Per-claim idempotency keys persisted across restart.
- Persistent replay ledger (usedSignatures validated hash format).
- Strict miner identity (block winner match) and finality/chain-membership checks (fail-closed).
- Economy invariants: supply cap, mining budget, halving, fee split, issuance.
- Wired into block apply path (ChainError named codes).

## 4. الاختبارات (أرقام)
- B85 focused: 14/14 pass.
- B50 reward claim adversarial: 19/19 pass.
- B47 reward claims: pass.
- Full `npm test`: 2596 tests, 2592 pass, 0 fail, 4 skip, exit 0 (duration ~1168s). No `long-outage-load` flake.

## 5. الثغرات المؤكدة/المحتملة
- Confirmed: 0 new (hardening only).
- Potential remaining: P1–P6 from B84 (owner decision).

## 6. عدم كسر الميزات
- لا تغيير Genesis، لا تغيير اقتصاد mainnet، لا تفعيل Mainnet، لا ميزة مالية جديدة، لا hybrid default.
- الخصوصية المخفية (shielded/SRSS/SPRE/SNN) غير ملموسة.
- لا حذف/إضعاف اختبار، لا skip، لا زيادة timeout.

## 7. فحوصات أمنية
- Fuzzing B84 ما زال 0 unclassified.
- Fail-closed على كل خطأ تحقق.

## 8. التوثيق
- `docs/AUDIT-2026-12-30-b85.md`, `plans/b85-report.md`, CHANGELOG 0.22.16.

## 9. الخطوة الجاية
- Owner review of P1–P6 and potential items.
- Push branch `b85-mining-economy-invariants` to origin (no PR).