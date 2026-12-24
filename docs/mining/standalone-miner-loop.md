# حلقة المعدّن المستقل (Standalone External Miner Loop)

**الحالة:** منفَّذ. حلقة `runExternalMiner` في `node/external-miner-client.js` تستعمل الآن leasing مجالات nonce (WORK_REQUEST/WORK_RESPONSE) بـ 65,536 nonce لكل طلب و 1,048,576 كحد أقصى لكل مهمة، مع إعادة اتصال و retry و rejection للعمل القديم بعد تغيّر parent/height و backoff. بلا Mainnet، بلا تغيير Genesis ولا الاقتصاد.

## ما يفعله

- يطلب مجالات nonce من عقدة حقيقية (HTTPS) بـ `fetchExternalMiningJob` (lease mode).
- يعيد الاتصال عند 429/timeout/lease منتهي بـ backoff أُسّي مع jitter.
- يرفض العمل القديم (stale) عند تغيّر parent أو height (jobId/lease mismatch أو job expired).
- يسجّل الحصص مع `submissionId` idempotent.
- يعيد محاولة submission عند فشل مؤقت.

## مسار التعدين للهاتف (Phone-friendly client path)

- `node/mobile-miner.js` (`runMobileMiner`) هو المسار phone-friendly: transport محقون، battery/network hooks، بدون قراءة عتاد.
- نفس عقد WORK_REQUEST/WORK_RESPONSE (65,536/1,048,576) و rejection للعمل القديم.
- توثيق: `docs/mining/mobile-miner.md`.

## 모듈ات معاد استخدامها

- `node/p2p-mining-messages.js` (WORK_REQUEST/WORK_RESPONSE schema)
- `node/mining-lease-store.js` (lease store)
- `node/mining-job-contract.js` (job contract + submission id)
- `node/mining-distribution.js` (distribution)
- `node/p2p-mining-anti-cheat.js` (anti-cheat)

## الاختبارات

- `tests/external-miner-https-transport.test.js` (lease mode)
- `tests/mining-concurrent-pressure.test.js` (ضغط متزامن بين عدة عقد)
- `tests/mobile-miner.test.js` (phone-friendly client)
