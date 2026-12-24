# السلطات الأربعة (Four Authorities)

**النطاق:** تهيئة تشغيل (بلا إطلاق Mainnet). المرجع (الأمن): `docs/security/witness-independent-quorum-profile.md`.

## 1. authorities

| authority | مسؤوليات | مفاتيح | ما تفشل الشبكة بدونه | إدارة المفاتيح |
|---|---|---|---|---|
| CONSENSUS (Witness/إجماع) | إنتاج والتحقق من الكتل، التوقيعات، Finality | مفتاح تحقق (ed25519) + مفتاح توقيع كتلة | لا إجماع، لا تقدم سلسلة | HSM/PKCS#11 (طبقة provider، fail-closed) |
| NETWORK (P2P) | نقل الرسائل، اكتشاف الأقران، الحماية من الإساءة | مفتاح هوية نظير (ed25519) | عزل عقد، لا انتشار | HSM/PKCS#11 (طبقة provider، fail-closed) |
| WALLET (التوقيع) | توقيع المعاملات، حماية الأصول | مفتاح توقيع محفظة (mldsa/ed25519) | لا معاملات موقّعة | HSM/PKCS#11 (طبقة provider، fail-closed) |
| TREASURY (الحكامة) | السحب من الخزينة، الترقية، الحكامة | مفتاح متعدد التوقيع (mldsa) | لا سحب خزينة، لا ترقية | HSM/PKCS#11 (طبقة provider، fail-closed) |

## 2. قواعد

- لا سلطتان تشاركان مفتاحاً أو جهازاً أو مضيفاً.
- التحقق البرمجي: `node/authority-roster.js` → `validateRoster()`.
- ربط التشغيل (B8): `ChainNode.init()` يحمّل roster (من الإعدادات) ويشغّل `validateRoster()` قبل أي عمل؛ عند نقص سلطة/مفتاح مكرر/roster مفقود ترفض العقدة البدء برمز `BAD_ROSTER`. بلا roster → سلوك قديم + تحذير في log.
- رفض توقيع من مفتاح ماشي ديال السلطة الصحيحة: `node.isAuthorityKey(role, key)` / `node.assertAuthority(role, key)`.
- طبقة مزوّد مفاتيح (file/memory/pkcs11) متوفرة فـ`node/keystore-provider.js`；pkcs11 يفشل مغلقاً بـ`HSM_UNAVAILABLE` ما لم يُهيأ HSM. التكامل مع توقيع المدقق (external signer) remains seam. الإعداد: `docs/operations/hsm-setup.md`.

## 3. فشل

- فقدان CONSENSUS: توقف الإنتاج.
- فقدان NETWORK: عزل.
- فقدان WALLET: لا معاملات.
- فقدان TREASURY: لا حكامة.
