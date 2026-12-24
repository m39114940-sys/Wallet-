# B12 — اقتصاد v1.1 + تعدين + تشفير هجين

## 1. الاقتصاد (v1.1)
- السقف 100,000,000 SNN ثابت (`ECON_MAX_SUPPLY`).
- الإصدار من ميزانية التعدين (60,000,000 SNN) بجدول `miningRewardAt`: 100 SNN/كتلة، نصف كل 300,000 كتلة.
- لا إصدار بعد السقف، لا تعويض تلقائي، لا صندوق أمن مفتوح.
- توزيع الرسوم 90/5/5 (validators/treasury/burn) عبر `splitBaseFee`.
- خزينة: timelock 1008 كتلة (`TREASURY_TIMELOCK_BLOCKS`).

## 2. تعدين + اقتصاد
- مكافأة المعدّن من `poolAddress` إلى منتج الكتلة، لا تتجاوز الرصيد.
- نقاط العمل (work points) توزّع `splitValidators` بين المدققين.
- إجمالي المعروض يبقى ≤ 100,000,000 SNN عبر كل halving.

## 3. تشفير هجين
- X25519 + ML-KEM-768 + HKDF-SHA256 + AES-256-GCM.
- مغلف versioned (`HYBRID_ENVELOPE_VERSION = 1`) مع رفض downgrade.
- مسار فعلي: `js/secure-messages.js` (`encryptText`/`decryptText`).
EOF