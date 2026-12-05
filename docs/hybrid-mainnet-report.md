# Current verified status — 2026-12-05

> This section supersedes the historical branch/status snapshot below. The remaining sections record an earlier audit baseline and must not be read as the current implementation state.

## Current facts on `main`

- **Chain-bound SNN transfers:** transfer signatures now include the chain ID in the signed message. Cross-chain replay is rejected by `tests/separation.test.js`; the older “transfer signature omits chainId” finding below is closed by the current implementation.
- **Hybrid fork choice:** `hybrid-v1` validates proof of work and compares cumulative work among fully validated candidate chains, while refusing candidates that rewrite the local committed prefix. Testnet retains its existing non-PoW rules. Validators still mine their own proposals; a separate miner role/interface is not implemented.
- **State commitments:** opt-in `stateRootVersion: 2` commits to SNN balances/nonces, withdrawal and faucet replay markers, validator stake/jail state, and the current EVM account root. V2 is selected only by a new Genesis; V1 and existing Testnet remain unchanged. The EVM root is not an Ethereum MPT root and does not cover contract code/storage.
- **VRF:** an RFC 9381 TAI implementation and reference-vector tests exist, but VRF is not wired into consensus proposer selection. The current JavaScript BigInt secret-key arithmetic is variable-time, so this implementation is not approved for production leader election.
- **Economics:** rule/treasury code and tests exist for explicitly configured chains, but Mainnet distribution, validator operating-cost assumptions, final fee/issuance policy, and Mainnet Genesis are not approved or configured.
- **Network bootstrap:** validator-to-validator HTTPS/TLS 1.3 with pinned SPKI identities and trusted-node configuration exists. Open peer discovery/seed-node bootstrap and permissionless relay operation are not implemented.
- **Wallet integration:** the browser wallet remains a local prototype and is not connected to the Node network or a public RPC endpoint.
- **Operations:** node data locking, durable anti-double-sign safety journal, bounded full-chain sync, and restart/replay protections exist. There is no authenticated snapshot sync or pruning; the sync path is capped and full-history replay remains required. There is no HSM-backed key storage.
- **Release evidence (verified 2026-12-05):** on main commit `1b5ef2243826c287ec6dc1cff7002c5d10209537`, GitHub Actions passed the full Node test suite (**520/520**, 0 failures) and the independent Python V2 reference vectors; CodeQL passed; Semgrep passed with **0 findings**; and OSV dependency scanning passed. These CI results are not a substitute for an independent protocol/security audit or public multi-machine network testing.

## Remaining launch blockers

1. Independent security/protocol review, including consensus, cryptographic implementation, storage recovery, and the TLS pinning trust model.
2. Production-safe VRF/unique-leader protocol or a formally accepted alternative proposer policy.
3. Approved Mainnet economics, token distribution, validator cost model, treasury governance, and exact Genesis.
4. Public multi-machine/network-partition testing, bootstrap/seed strategy, monitoring, incident response, backup and recovery procedures.
5. Wallet-to-node integration with a reviewed authenticated RPC trust model.
6. A decision on relay participation, snapshot/checkpoint sync, chain retention, and scale limits.
7. HSM/OS-backed validator key protection and an explicit licensing decision.

No Mainnet activation, existing Testnet migration, real-funds operation, or unapproved economic/Genesis change is authorized by this status note.

---

# تقرير فحص المستودع قبل مرحلة Hybrid PoW + PoS

الفرع: `hybrid-mainnet-foundation` (من `security-hardening` عند `c9ceb5d`).
الغرض: تحديد ما هو منفّذ فعلاً وما هو ناقص قبل أي توسع.

## 1. البنية الحالية

| الطبقة | الملفات | الحالة |
|---|---|---|
| دفتر المحفظة والتوقيع (المتصفح) | `js/ledger.js`, `js/signing.js`, `js/keystore.js`, `js/app.js` | منفّذ، وأُضيف له تحقق صارم في مرحلة سابقة |
| سلسلة الكتل وقواعد الانتقال | `chain/core.js` | منفّذ: كتل مع شهادات اعتماد موزونة، وأدلة توقيع مزدوج، وعقوبات وسجن |
| الأوزان والحصص | `chain/weights.js` | منفّذ بأعداد صحيحة `BigInt`، مع سقف لكل مدقق |
| الإجماع | `chain/consensus.js` | منفّذ: جولات واقتراح وتصويت وقفل وتخطٍّ وإعادة إرسال |
| الاستخراج العشوائي | `chain/vrf.js` | مكتوب ومختبر جزئياً، **غير مطابق لمتجه RFC 9381** ولم يُربط بالإجماع |
| عقدة الشبكة | `node/node.js`, `node/cli.js` | منفّذ: HTTP عبر TLS 1.3 متبادل مع بصمات مثبتة، ومزامنة، وتحديد معدل |
| مفاتيح المدققين | `node/keyfile.js` | مشفّرة بعبارة مرور، بلا HSM |
| أدوات الشبكة | `node/tools.js` | ينشئ Genesis اختبارياً ومفاتيح مدققين |

## 2. ما الذي يحقق متطلبات المواصفة الآن

- **فصل الشبكات**: كل رسالة توقيع مرتبطة بـ`chainId`، والشهادة لسلسلة أخرى تُرفض (`attacks.test.js`). **استثناء معروف**: التحويل الموقّع لا يشمل `chainId`، فيُقبل على سلسلة أخرى لها الحسابات نفسها (موثّق كثغرة 19).
- **الشبكة المتعددة العقد**: أربع عقد عبر HTTPS متبادل تتفق على الكتل، وتتحمل فقد 30% من الرسائل (`lossy.test.js`)، وتعيد إرسال رسائلها.
- **مزامنة عقدة جديدة**: موجودة في `network.test.js`.
- **التعامل مع تعطل المدققين**: موجود ضمن `network.test.js` (يتوقف التقدم دون نصاب، ويستأنف بعد العودة).

## 3. الفجوات بالنسبة للمواصفة

| المتطلب | الحالة |
|---|---|
| Proof of Work | مدمج في قاعدة `hybrid-v1` فقط: كل كتلة تحمل إثباتاً يُتحقق منه في `applyBlock` مقابل الهدف المحسوب من الأسلاف، مع تعديل للصعوبة عند حدود النافذة. لا فصل لدور المعدّن بعد، ولا اختيار سلسلة بأعلى عمل |
| اقتراح الكتل من المعدّنين وفق قاعدة معلنة | **غير منفّذ**، والتصميم في `docs/hybrid-consensus.md` بانتظار الموافقة |
| اختيار السلسلة بأعلى عمل مع حد لإعادة التنظيم | **غير منفّذ** |
| Seed nodes واكتشاف النظراء (Peer Discovery) | **غير منفّذ**. القائمة مغلقة من الإعداد، وهذا متعارض مع المواصفة |
| عقد على أجهزة مستقلة عبر الإنترنت | **غير مُختبر**. يحتاج أجهزة وعناوين عامة لا أملكها |
| ربط المحفظة بالعقد عبر HTTPS بشهادة موثوقة | **غير منفّذ**. يحتاج نطاقاً وشهادة CA عامة |
| اقتصاد: إصدار، مكافآت، رسوم، رهن، حرق | **غير منفّذ**، والتوثيق في `docs/economics-proposal.md` بانتظار قرار المالك |
| Genesis مستقل لـMainnet | **غير منفّذ**، ينتظر التوزيع المعتمد |
| إزالة الصنبور في Mainnet | الصنبور موجود في Genesis الاختباري فقط، ويجب أن يبقى كما هو في Testnet |
| تدقيق أمني مستقل | **غير متاح** من هذه البيئة |

## 4. ملاحظات على الكود تستحق المعالجة

- `chain/vrf.js`: متجه RFC 9381 لا يطابق، وسبب الفرق غير محسوم.
- `chain/core.js`: `TESTNET_FAUCET_UNITS` يُمنح لكل عنوان في Genesis. هذا مقبول للاختبار فقط، ويجب ألا يُنقل إلى أي Genesis رئيسي.
- المُقترِح يُنتج كتلاً فقط عند وجود معاملات معلقة، وهذا مقصود، لكنه يجب أن يُراعى في المراقبة.
- الشبكة الحالية كلها مدققون مغلقون. لا يوجد دور للعقد غير المدققة (relay).

## 5. الخطوة التالية

1. مراجعة `docs/hybrid-consensus.md` والموافقة أو التعديل.
2. مراجعة `docs/economics-proposal.md` وتحديد القيم النهائية، وهي قرار المالك وحده.
3. بعد الموافقة: دمج `chain/pow.js` في قواعد كتل `hybrid-v1` لسلسلة جديدة فقط، دون تغيير قواعد Testnet.

## 6. تحديث: حماية النهائية واختيار السلسلة وحاجز النظراء

- أُضيفت حماية النهائية: لا تُقبل سلسلة تعيد كتابة كتلة مُلتزَم بها.
- اختيار السلسلة في `hybrid-v1` بالعمل التراكمي، مع الإبقاء على القاعدة الطولية في Testnet.
- أُضيف حاجز النظراء الذي يحظر بصمة الشهادة عند تكرار الأخطاء المعرّفة.
- النتيجة: 181 اختباراً ناجحاً، و1 متخطّى (متجه VRF). الاختبارات الجديدة: `forkchoice.test.js` و`guard.test.js`.
- المخاطر المتبقية ومعايير الانتقال إلى Mainnet موثقة في `SECURITY_ARCHITECTURE.md` القسم 7 وما قبله. لا يزال اكتشاف النظراء، وعقد البذور، وتسجيل المدققين، وتدقيق مستقل، واختبار متعدد الأجهزة، والاقتصاد، غير منفذة.
