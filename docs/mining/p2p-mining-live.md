# التعدين عبر P2P بين العقد الموثوقة

**الحالة:** منفَّذ ومختبَر، مطفأ افتراضياً (`peerMining: true` كيتم تفعيلو صراحة).

هاد الوثيقة كتوضح كيفاش عقدة SmartNode كتطلب حل إثبات العمل من عقدة أخرى موثوقة، وشنو كتقبل وشنو كترفض. الهدف: النواة ما تبقاش كتعدن بوحدها فكل بلوك، بلا ما نعطيو للـminer أي سلطة على البلوك ولا على التصويت.

## القطع

| الملف | الدور |
|---|---|
| `node/mining-p2p-service.js` | الطبقة اللي كتجمع broker + registry + رسائل P2P. |
| `node/mining-job-broker.js` | حدود لكل peer: 8 وظائف، 256 إجمالاً، 30 إرسال فـ10 ثواني. |
| `node/mining-job-contract.js` | تحقق PoW، target مشتق محلياً، رفض العمل القديم، منع الإعادة. |
| `node/p2p-mining-messages.js` | رسائل WORK_ANNOUNCE/WORK_SOLUTION/WORK_STATUS/WORK_REJECT. |
| `node/mining-submission-store.js` | سجل دائم: نفس الوظيفة ما كتقبلش جوج مرات حتى من بعد restart. |

## المسار الكامل

1. المدقق (`ChainNode`) كيجمع البلوك المرشح محلياً.
2. `mineWithPeers` كيحسب الـtarget من تاريخ السلسلة المحلي، وكيسجل الوظيفة فـbroker.
3. كيصيفط `WORK_ANNOUNCE` لعقدة واحدة موثوقة، بترتيب دوري بين الـpeers.
4. الـpeer كيرجع `WORK_SOLUTION` على `POST /mining/solution`.
5. العقدة كتتحقق: الوظيفة ديال هاد الـpeer، الحصة، PoW، الـtarget، الـtip الحالي، ومنع الإعادة.
6. الـnonce كيتلصق فالبلوك المرشح بالضبط، وأي تبديل فـtransactions ولا parent ولا timestamp = رفض.

أي خطأ، timeout، ولا رفض = العقدة كترجع للتعدين المحلي. ما كتوقفش إنتاج البلوكات.

## المسارات

| المسار | الشرط | الجواب |
|---|---|---|
| `GET /mining/status` | التعدين P2P مفعّل | height, tipHash, peers, jobs, pending, limits |
| `POST /mining/solution` | peer معروف من شهادة TLS مثبتة | `WORK_STATUS` ولا `WORK_REJECT` |

بلا `peerMining`: الجوج كيرجعو 404. بلا هوية peer موثقة: 403 `MINING_PEER_UNKNOWN`.

## شنو كيترفض

| الحالة | الكود |
|---|---|
| tip تبدل من بعد الإعلان | `MINING_JOB_STALE` |
| غير هاد الـpeer صاحب الوظيفة | `MINING_BROKER_JOB_UNKNOWN` |
| نفس الوظيفة مقبولة من قبل | `MINING_JOB_ALREADY_CONSUMED` |
| nonce ما كيحققش الـtarget | `POW_INVALID` |
| رسالة منتهية الصلاحية | `MINING_MSG_EXPIRED` |
| رسالة من سلسلة أخرى | `MINING_MSG_WRONG_CHAIN` |
| peer فوق الحصة | `MINING_BROKER_BACKPRESSURE` |

## طلب مجال nonce (WORK_REQUEST)

الـpeer صاحب الوظيفة يقدر يطلب مجال بدل ما يحل كلشي: `handleWorkRequest` كيرجع `WORK_RESPONSE` فيه `nonceStart`، `nonceCount` (65,536 كحد أقصى)، و`leaseId` مشتق من الوظيفة والـpeer والمجال.

- المجالات ما كيتلاقاوش: كل طلب كيبدا من فين وقف اللي قبلو، على نفس الوظيفة.
- حد لكل وظيفة: 1,048,576 nonce و16 مجال. المجال اللي زايد = `MINING_BROKER_BACKPRESSURE`.
- غير صاحب الوظيفة = `MINING_BROKER_JOB_UNKNOWN`، سلسلة غالطة = `MINING_JOB_WRONG_CHAIN`، وظيفة منتهية = `MINING_JOB_EXPIRED`.
- المجال غير تلميح للبحث: القبول مازال كيدوز من broker وregistry والتحقق من PoW.

## عدادات `GET /mining/status`

`announced`، `accepted`، `rejected` مع `pending` والحدود. بلا مفاتيح ولا عناوين ولا job IDs.

## حل تلقائي عند الـpeer

`POST /mining/work` كيقبل `WORK_ANNOUNCE` من peer موثوق، يعاود يحسب الـtarget من عندو (proposer ما يقدرش يفرض target أسهل)، يرفض العمل القديم أو target مخالف، ومن بعد يحل الـheader ويعطي `WORK_SOLUTION` فنفس الجواب. الـproposer كيعاود يتحقق من كلشي.

## المحاكاة فـGitHub Actions

`scripts/mining-simulation.js` + `.github/workflows/mining-simulation.yml`: proposer و3 miners، 12 بلوك، peer يقطع الاتصال ويرجع، عمل قديم، target مبدل، وflood ديال 40 إرسال من peer واحد. النتيجة كتطلع فـartifact `mining-simulation-report.json` (كتخدم كل يوم 04:30 UTC وكل PR كيمس التعدين).

## ما مازال ناقص (M3)

- اختبار على شبكة حقيقية بين عقدتين بTLS مثبت (المحاكاة كتستعمل transport داخلي).
- `WORK_REQUEST` negotiation؛ الإعلان كيوصل بالوظيفة مباشرة.
- قياس أداء (nonce/s) وضغط متزامن على broker تحت حمل شبكي حقيقي.
- بلا Mainnet، وبلا تغيير فـGenesis ولا الاقتصاد.
