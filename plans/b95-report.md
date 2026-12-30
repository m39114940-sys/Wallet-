# B95 Report — تغطية التوقيع الهجين + fail-closed

## 1. الهدف
مصفوفة تغطية + سد الفراغات + fail-closed + سكريبت تدقيق.

## 2. الملفات
- `docs/hybrid-coverage.md`
- `scripts/audit-hybrid-coverage.mjs`
- `node/hybrid-vote-signing.js`
- `tests/security/b95-hybrid-coverage.test.js`

## 3. الإصلاحات
- Audit script exit 0 (7/7 covered).
- fail-closed verifyVoteHybrid.

## 4. الاختبارات (أرقام)
- B95 targeted: 4/4 pass.
- Full npm test: 2667 tests, 2663 pass, 0 fail, 4 skip.

## 5. الثغرات
- Confirmed: vote verify fail-closed. Potential: runtime adoption.

## 6. عدم كسر الميزات
- No Genesis/economics/mainnet; shielded untouched; no new crypto.

## 7. فحوصات أمنية
- Downgrade rejected; invalid ML-DSA rejected.

## 8. التوثيق
- Audit + report + CHANGELOG 0.22.26 + README.

## 9. الخطوة الجاية
- قرار المالك: runtime adoption.