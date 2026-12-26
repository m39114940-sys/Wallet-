# تقرير جاهزية التعدين — 2026-12-23

الهدف المتفق عليه: جاهزية 80٪ للتعدين قبل أي خطوة لـMainnet. هاد التقرير كيقيس اللي منفَّذ ومختبَر فـ`main`، ماشي اللي مخطَّط.

## النسب

| المجال | النسبة | اللي منفَّذ | الناقص |
|---|---|---|---|
| عقد الوظيفة وتحقّق PoW | 100٪ | job مشتق من الـheader، target محلي، رفض القديم والمنتهي | — |
| حدود إساءة الاستعمال (broker) | 90٪ | 64 peer، 8 وظائف/peer، 256 إجمالاً، 30 إرسال/10ث، backpressure، اختبار flood | قياس تحت حمل شبكي حقيقي |
| منع إعادة الإرسال الدائم | 85٪ | سجل بالـfsync + compact، اختبارات restart | حاجز مشترك بين عدة عقد (consensus-backed) |
| رسائل P2P | 100٪ | version، chainId، genesisHash، ttl، hop ≤4، حجم ≤64KB، WORK_REQUEST بمجالات nonce محدودة، ربط بـloop مستقل | — |
| ربط العقدة الحية | 90٪ | إعلان + حل تلقائي + قبول + fallback + status + مسار TLS مثبت مختبَر | عقدتين كاملتين مع consensus فـCI |
| محاكاة واختبارات فـActions | 80٪ | 12 بلوك، 3 miners، قطع/رجوع، stale، target مبدل، quota، TLS مثبت، artifact يومي | عدة عمليات حقيقية بconsensus فـCI |
| miner مستقل / بروتوكول مفتوح للهواتف | 75٪ | نقل HTTPS مخصص للـminers + SDK + رسائل موثقة | عمل فعلي من هاتف بلا تطبيق إلزامي |
| توزيع المكافآت والنقاط | 40٪ | lease store، distribution، anti-cheat باختبارات | ربط المكافأة بالإجماع والاقتصاد (موقوف بموافقة المالك) |
| قياس الأداء | 70٪ | status endpoint + `scripts/mining-benchmark.js` فـActions (nonce/s) | ضغط متزامن بين عدة عقد |

**التقدير الإجمالي المرجّح: ≈81٪.**

## الاختبارات

- `tests/mining-*.test.js`, `tests/p2p-mining-*.test.js`, `tests/external-min*.test.js`: خضر محلياً (96+ اختبار قبل المرحلة 17).
- `tests/mining-p2p-service.test.js`: 12 اختبار بعد المرحلة 17.
- `scripts/mining-simulation.js`: كل الفحوصات true (12/12 بلوك من الـpeers، 0 fallback، stale وtarget وquota مرفوضين).
- `scripts/mining-benchmark.js`: 3 قياسات، median nonce/s، artifact فـActions.
- `.github/workflows/mining-simulation.yml`: كيخدم على PR، push لـmain، وكل يوم 04:30 UTC.

## شنو كيمنع 80٪ كاملة

1. عقدتان كاملتان بconsensus فـCI (المسار والTLS مختبَرين، ولكن بstub node).
2. benchmark nonce/s وضغط متزامن.
3. ربط المكافآت بالإجماع؛ هادشي قرار 경제ي ديال المالك وما تغيرش.

## قواعد ثابتة

بلا Mainnet، بلا تغيير فـGenesis ولا الاقتصاد بلا موافقة المالك، وكل ادعاء خاصو اختبار قابل لإعادة التشغيل فـGitHub Actions.

## B34: Fair mining, anti-Sybil, power accounting, multi-process proof

- Fair allocation via seeded shuffle/rotation; shareWeight on jobs.
- Double-credit guards across full path; typed rejection for stale/forged shares.
- Identity binding, rate limits, in-flight ceilings, churn cost, reputation (never replaces PoW).
- Energy accounting (measured/estimated/unavailable), instrumentation only.
- Multi-process proof test with 10+ real child processes.
- Production gate unchanged; no consensus/Genesis/economy changes.
