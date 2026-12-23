# قياس سرعة التعدين

`scripts/mining-benchmark.js` كيقيس عدد الـnonces فالثانية على جهاز الـCI، وكيسجل النتيجة فـ`artifacts/mining-benchmark-report.json` فكل تشغيل.

## كيفاش كيخدم

- header ثابت (chainId، height، parent، merkle root، timestamp) وtarget بـ`1<<240` (حل واحد فـ~65 ألف هاش).
- warm-up صغير، من بعد 3 قياسات ديال 200,000 محاولة.
- التقرير كيعطي: كل تشغيل (attempts, solved, elapsedMs, noncesPerSecond)، median، و3 فحوصات (throughput موجب، كل التشغيلات كملات).
- ما كاينش حد أدنى يفشل الـCI: العدد كيتسجل باش نقارنو بين التشغيلات، والقرار ديال الصعوبة ديال الشبكة ماشي هاد الرقم.

## كيفاش تقراه

- **medianNoncesPerSecond** هو الرقم اللي كيخصك.
- إلا طاح بزاف بين جوج تشغيلات، السبب غالباً ضغط على runner ولا target ماشي هو نفسه.
- هاد القياس ماشي وعد بصعوبة الشبكة ولا بأمانها. هو غير سرعة الجهاز.

## التشغيل

```
node scripts/mining-benchmark.js artifacts/mining-benchmark-report.json
```

فـGitHub Actions كيخدم فـ`.github/workflows/mining-simulation.yml` مع المحاكاة، والملفات كتطلع فـartifact واحد.
