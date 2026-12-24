# إعداد HSM/PKCS#11 (Keystore Provider)

**النطاق:** طبقة مزوّد مفاتيح قابلة للتبديل. لا تفعيل Mainnet.

## 1. المزوّدات

- `file` (افتراضي): ملف مفتاح مشفّر AES-256-GCM (السلوك الحالي).
- `memory`: مفتاح Ed25519 في الذاكرة (للاختبارات).
- `pkcs11`: واجهة PKCS#11/HSM. **يفشل مغلقاً** برمز `HSM_UNAVAILABLE` ما لم تُهيأ مكتبة PKCS#11 وفتحة (slot) عاملة.

## 2. الواجهة الموحّدة

- `getPublicKey()` → المفتاح العام (hex، 32 بايت).
- `sign(data)` → توقيع Ed25519 (Uint8Array، 64 بايت).
- `rotate(next?)` → تدوير المفتاح؛ المفتاح القديم يبقى صالحاً للتحقق حتى نهاية نافذة التدوير.
- `health()` → `{ ok, detail }`.

## 3. التدوير (rotation)

- المفتاح القديم يُحفظ في قائمة `previous` مع `expiresAt = now + rotationWindowMs`.
- `verify(data, signature)` يقبل توقيعاً من المفتاح الحالي أو أي مفتاح قديم لم تنتهِ نافذته.
- بعد انتهاء النافذة، المفتاح القديم يُرفض (fail closed).

## 4. PKCS#11 / HSM

- تهيئة `createKeystoreProvider("pkcs11", { modulePath, slot, pin, keyLabel })`.
- بدون `modulePath` أو при отсутствии нативной привязки: `getPublicKey`/`sign`/`rotate` يرمون `HSM_UNAVAILABLE`.
- `health()` تعيد `{ ok: false, code: "HSM_UNAVAILABLE" }`.
- التكامل مع مسار توقيع المدقق (external signer) remains seam: يمكن توصيل مزوّد خارجي عبر `signMessageWithKeyProvider`.

## 5. إعداد (مثال)

```js
import { createKeystoreProvider } from "../../node/keystore-provider.js";
const provider = createKeystoreProvider("pkcs11", {
  modulePath: "/usr/lib/softhsm/libsofthsm2.so",
  slot: 0,
  pin: process.env.HSM_PIN,
  keyLabel: "snn-consensus",
  rotationWindowMs: 60_000,
});
console.log(provider.health());
```

## 6. ملاحظات أمنية

- لا مفتاح خاص يغادر HSM.
- فشل مغلق: any unavailable HSM → no signing.
- rotation window قابل للتكوين؛ القيمة الافتراضية 60 ثانية.
```

Let's fix Russian leftover.<|end|><|start|>Assistant to=run_terminal_command<|channel|>analysis <|constrain|>xml<|message|><rfl:parameter name="command">
cd /workspace/chats/f6d5091bba8a101746f7c0e3/repo && python3 - <<'PY'
p='docs/operations/hsm-setup.md'
s=open(p).read()
s=s.replace('أو при отсутствии нативной привязки','أو عند غياب الربط الأصلي')
open(p,'w').write(s)
print('done')
PY