# تشغيل عقدة Relay مستقلة

تعمل عقدة Relay كعقدة شبكة كاملة للتحقق من السلسلة ومزامنتها وتمرير المعاملات والكتل ورسائل النظراء، لكنها لا تملك مفتاح مدقق ولا تقترح كتلًا ولا تصوّت عليها. لا يضيف تشغيلها أي مدقق إلى Genesis ولا يغيّر أوزان الإجماع.

## المتطلبات

- Node.js 20 أو أحدث والاعتماديات المثبتة للمشروع.
- Genesis الخاص بالشبكة.
- هوية Ed25519 مستقلة للعقدة، محفوظة في ملف مشفر.
- شهادة TLS ومفتاحها الخاص.
- قائمة ثقة تشغيلية تربط هويات النظراء ببصمات شهادات TLS.

## إنشاء الهوية والشهادة

أنشئ هوية العقدة باستخدام عبارة مرور قوية:

```bash
SNN_IDENTITY_PASSPHRASE='choose-a-long-secret' node node/tools.js identity ./relay-identity.json
```

أنشئ شهادة TLS ذاتية التوقيع. يجب أن تُوزّع بصمتها على المشغلين الذين سيضيفون هذا الـRelay إلى قوائم الثقة:

```bash
openssl req -x509 -newkey ed25519 -nodes \\
  -keyout ./relay-tls-key.pem -out ./relay-tls-cert.pem \\
  -days 365 -subj '/CN=snn-relay'
# The network pins SHA-256(SPKI), not the certificate-file fingerprint.
openssl x509 -in ./relay-tls-cert.pem -pubkey -noout | \\
  openssl pkey -pubin -outform DER | openssl dgst -sha256
```

احمِ ملفات الهوية ومفتاح TLS بصلاحيات مقيدة، ولا تضع عبارة المرور في سجل الأوامر أو ملفات عامة.

## قوائم الثقة

ملف relay-trust.json يحتوي على المدققين أو النظراء الذين يسمح هذا الـRelay بالاتصال بهم. لكل مدخل الحقول nodeId وpublicKey وtlsFingerprint، ويمكن إضافة url لتفعيل الاتصال الصادر التلقائي:

```json
[
  {
    "nodeId": "<validator-node-id>",
    "publicKey": "<validator-ed25519-public-key-hex>",
    "tlsFingerprint": "<validator-tls-sha256-fingerprint-hex>",
    "url": "https://validator.example:8001"
  }
]
```

على كل مدقق أو عقدة تريد الاتصال بهذا الـRelay إضافة هوية الـRelay وبصمة شهادة TLS الخاصة به إلى قائمة الثقة المحلية لديها. تبادل عناوين /peers لا يضيف الثقة تلقائيًا؛ العناوين المكتشفة تبقى غير نشطة حتى نجاح تثبيت TLS ومصافحة الهوية.

## التشغيل

```bash
SNN_IDENTITY_PASSPHRASE='choose-a-long-secret' node node/relay-cli.js \\
  --port 8100 --host 0.0.0.0 --self https://relay.example:8100 --data ./relay-data \\
  --genesis ./net/genesis.json \\
  --identity ./relay-identity.json --trust ./relay-trust.json \\
  --tls-key ./relay-tls-key.pem --tls-cert ./relay-tls-cert.pem \\
  --peer https://validator.example:8001 --store log
```

الخيارات المطلوبة: --port و--data و--genesis و--identity و--trust و--tls-key و--tls-cert. يمكن تكرار --peer. استخدم --self للإعلان عن عنوان HTTPS العام عندما يكون --host هو 0.0.0.0 أو عنوان ربط محلي. يقبل --store json أو --store log. عند التشغيل يحمّل Relay السلسلة ويعيد التحقق منها، ثم يحاول المزامنة من النظراء المحددين، وبعدها يبدأ خدمة HTTPS.

لا يوجد خيار --validator-key عمدًا. يمرر البرنامج validator: null إلى ChainNode، ولذلك لا يفتح مفاتيح مدققين ولا يشارك في الإجماع. يظل Relay خاضعًا لقواعد TLS المثبتة وقوائم الثقة وحدود HTTP والمزامنة نفسها التي تطبقها العقد.

## حدود مهمة

- يجب أن تكون شهادة Relay معروفة مسبقًا لدى كل طرف يتصل به؛ لا توجد سلطة شهادات عامة أو اكتشاف ثقة آلي.
- Relay لا يعوّض المدققين ولا يستطيع اعتماد كتلة عند فقدان نصاب المدققين.
- Relay يخزن السلسلة كاملة حاليًا؛ لا توجد snapshots موثوقة أو pruning.
- لا تتصل محفظة المتصفح بهذا الـRelay تلقائيًا. واجهة المحفظة تحتاج تكاملًا منفصلًا ومراجعة أمنية.
- هذا التنفيذ لا يجعل Testnet أو Mainnet جاهزة للأموال الحقيقية، ولا يمثل تدقيقًا أمنيًا مستقلاً.
