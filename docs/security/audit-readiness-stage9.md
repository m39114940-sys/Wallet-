# جاهزية التدقيق — المرحلة 9

## النطاق

- 4 مدقّقين (كحد أدنى 10 لـ10% cap في الإنتاج)، Testnet فقط.
- لا أموال حقيقية، لا تفعيل Mainnet.

## حدود الثقة (Trust boundaries)

- العقدة (node) تثق بـgenesis وقائمة المدقّقين.
- المحفظة تثق بالعقدة (WebSocket/TLS) ولا تعرض رصيداً بدون قراءة.
- الموقّع (signer) منفصل (four independent operators) — authority separation.

## فصل الصلاحيات (4 operators مستقلّون)

1. تشغيل العقدة (node operator)
2. حمل مفتاح المدقّق (validator key holder)
3. تشغيل الموقّع (signer operator)
4. نشر التحديثات (release signer / TUF)

كل دور له هوية ومنافذ separate. لا role يجمع key + release + signer.

## إدارة المفاتيح

- مفاتيح المدقّق مشفّرة (scrypt + AES-256-GCM) at rest.
- TLS 1.3 + mTLS بين النظائر.
- **ما يزال ناقصاً:** لا HSM / OS keystore (software keys only). لا hardware-backed signing.

## افتراضات سلامة/حيوية الإجماع

- Quorum >2/3 (3 من 4).
- finality حتمية: كتلة quorum لا تُعاد كتابتها.
- liveness: при ≥2/3 online، التقدم مستمر.
- VRF selection م determinism وقابل للتحقق (chain id + epoch/round + seed).

## أمن التحديث (TUF)

- root/targets/snapshot/timestamp، توقيعات threshold، monotonic version، expiry، rollback/freeze/mix-and-match rejected.
- docs/security/update-security.md.

## القيود المعروفة

- Software keys (no HSM).
- Localhost drills only (no real multi-host yet).
- Phone P2P tested in Node with in-process transport double; two real phones not yet tested.
- CodeQL note: js/disabling-certificate-validation on mutual-TLS server (false positive, documented).

## ملفات الأدلة (للتدقيق)

- docs/evidence/stage9-testnet-drill.json
- docs/evidence/stage9-bench.json
- docs/security/testnet-drill-stage9.md
- docs/performance-stage9.md
- docs/AUDIT-2026-12-17-gap-matrix.md (section 25)
- scripts/audit-evidence.mjs (regenerate + check)

## التحقق

```sh
node scripts/audit-evidence.mjs
```

يجب أن يطبع ALL PASS.
