# B89 Report — محاسبة مكافآت التعدين تحت shares معادية

## 1. الهدف
منع الحساب المزدوج وضمان وزن عادل under adversarial shares.

## 2. الملفات
- `node/reward-security.js`
- `chain/ledger-invariants.js`
- `node/hybrid-mining-transport.js`
- `tests/security/b89-mining-reward-accounting.test.js`
- `docs/AUDIT-2026-12-30-b89.md`

## 3. الإصلاحات
- Evidence key: SHA256(solutionHash:jobId:minerKey:nonceStart:nonceCount).
- Per-peer weight cap (default 5000 bps).
- Invariant: sum payouts ≤ block budget, no duplicate claim.
- Hybrid submitShare passes evidence.

## 4. الاختبارات (أرقام)
- B89 targeted: 6 tests, 6 pass.
- Existing reward: 12/12 pass.

## 5. الثغرات
- Confirmed: double accounting across paths; sybil peer weight. Potential: unified store across paths.

## 6. عدم كسر الميزات
- لا تغيير Genesis/economics/mainnet. الخصوصية المخفية غير ملموسة.

## 7. فحوصات أمنية
- Fail-closed on duplicate evidence, per-peer cap overflow, budget overflow, duplicate claim.

## 8. التوثيق
- Audit + report + CHANGELOG 0.22.20 + README index.

## 9. الخطوة الجاية
- قرار المالك: production config, unified store.