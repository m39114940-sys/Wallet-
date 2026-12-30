# B84 Report — تدقيق وتقوية مسارات التعدين والمكافآت

## 1. عدد الملفات المراجعة
8 ملفات مراجعة يدوياً: `node/mining-supervisor.js`, `node/reward-claim-store.js`, `node/p2p-mining-messages.js`, `node/mining-p2p-service.js`, `node/hybrid-mining-transport.js`, `node/phone-resource-supervisor.js`, `node/fee-model-unified.js`, `node/tx-lifecycle.js`. بالإضافة إلى `node/state-snapshot.js` و`node/tx-settlement-log.js` ضمن fuzzing.

## 2. الثغرات المؤكدة (بالدليل)
0 ثغرات مؤكدة. لا إصلاح كود. الدليل: fuzzing (unnamedTotal 0) + مراجعة يدوية (fail-closed named errors).

## 3. المخاطر المحتملة
6 (P1–P6) موثقة في `docs/AUDIT-2026-12-30-b84.md` §4. لم تُطبّق إصلاحات (لا دليل على قابلية إعادة الإنتاج).

## 4. الإصلاحات
لا إصلاح كود (no confirmed vulnerability). أُضيفت `decodeCanonicalBase64`? لا — ذلك كان B83. B84: fuzzing + audit + docs only.

## 5. الاختبارات
- `tests/security/b84-mining-fuzz.test.js` — 6 tests, fixed seed, <60s.
- `scripts/fuzz-parsers.mjs` — 18 targets (7 original + 11 mining/reward).
- Fuzzer result: seed 20261230, 40 iterations, unnamedTotal 0.

## 6. المراجعة الأمنية
- Mining messages: strict schema, named errors. OK.
- Reward claims: signature + identity + replay + rate limit. OK.
- Tx lifecycle/settlement: explicit transition table, durable log. OK.
- Phone resources: fail-safe pause on missing signals; hysteresis. OK (potential P1).
- Fees: cap behavior documented; potential P3/P4.

## 7. ما لم يُنجز ولِماذا
- Hybrid transport E2E fuzz not run (heavy, key setup) — covered by existing unit tests.
- No Mainnet/Genesis/economics/hybrid-default changes (by constraint).
- No fix for potential items (no confirmed reproducible vulnerability).
- Full npm test result below.

## 8. الخطوة الموالية
- Owner reviews P1–P6.
- Merge B83 (#757) and B82 first.
- Re-run full suite in CI.

## 9. نتيجة npm test
Full suite on branch: tests 2578, pass 2574, fail 0, skip 4, duration ~1123s, exit code 0. No `long-outage-load` flake.

## 10. مراجعة الدمج
- دمجت main (B83، `5be3df5d`) فـ`b84-mining-reward-audit`. التعارضات: CHANGELOG (B84 ولى 0.22.15 وB83 بقى 0.22.14)، docs/README.md (جوج الإدخالات)، scripts/fuzz-parsers.mjs.
- الـfuzzer تولد دمج كامل: 18 target، الأولين 7 ولّاو كيبداو من seeds حقيقية + mutateObject/duplicateKeyJson/classify ديال B83، والتعدين والمكافآت زايدين.
- لقيت ثغرة صغيرة فـالمراجعة: mutation ممكنة تكون no-op (مثلاً version كيتحط لقيمتو) وكتتحسب accepted → زدت `mutateJson` كيعاود حتى يتبدل الملف فعلاً. دابا ماشي blob ديال المحفظة ما كيتقبل بعد التخريب.
- تقرير الـfuzzer ولا فيه `distinctCodes` لكل target (الاختبار ديال B83 كيعتمد عليه).
- بعد الدمج: 10/10 اختبارات B83+B84، 35/35 فـsuiten المرتبطة، unnamedTotal 0. الـfull suite فـCI.
