# Runbook: شبكة اختبار محدودة بأمر واحد (Limited testnet)

## الغرض

أمر واحد يشغّل شبكة اختبار محدودة، يثبت التوافق (consensus)، يرسل معاملة،
يعيد تشغيل عقدة، ويعالج انقساماً، ثم يكتب evidence. نجاح الأمر يعني أن كل خطوة
مرّت. لا نجاح جزئي.

## الأمر

```
node scripts/testnet-limited.mjs \
  --chain-id snn-testnet-limited \
  --name "limited testnet" \
  --validators 4 \
  --round-ms 500 \
  --out ./testnet-run \
  --evidence ./evidence
```

أو عبر `npm run testnet:limited -- --chain-id ...`.

## الشروط المسبقة (preflight)

يرفض الأمر قبل أن يبدأ أي شيء:

- `chain-id` من نوع mainnet مثل `snn-mainnet`: `RUNBOOK_MAINNET_FORBIDDEN`.
- عدد مدققين خارج 4..7.
- `round-ms` أقل من 500.
- اقتصاد مفعّل بلا `--allow-economics`.

الرفض يخرج بالكود 2. فشل خطوة يخرج بالكود 1. النجاح يخرج بالكود 0.

## المخرجات

في مجلد `--evidence`:

- `limited-testnet-<chain-id>-<timestamp>.json`: الخطة، ملخص كل خطوة، بصمة
  التقرير (`reportHash`)، وبصمة الـevidence.
- `.md` بنفس الاسم: ملخص للقراءة السريعة.

## الخطوات داخل التشغيل

1. تشغيل المدققين والوصول إلى توافق.
2. إرسال تحويل موقّع.
3. إعادة تشغيل مدقق وعودته.
4. معالجة انقسام الشبكة.
5. التحقق من النهائية وحالة السلسلة.
6. كتابة الـevidence.

## عند الفشل

اقرأ `failedSteps` في الـJSON. الخطوة الفاشلة تسمّي نفسها. أعد التشغيل مع
`--keep-artifacts` لتحتفظ بحالة العقد، ثم راجع
`docs/operations/tx-lifecycle-and-recovery.md`.

## ما لا يفعله

- لا يفتح Mainnet ولا يغيّر Genesis أو الاقتصاد.
- لا يشغّل HSM حقيقياً: التوقيع في الاختبار محدود.
- لا يغطي حملاً طويلاً أو شبكة بأكثر من 7 مدققين.
