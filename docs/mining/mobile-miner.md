# تعدين الهواتف (Mobile Miner)

**الحالة:** منفَّذ كوحدة قابلة للاختبار (`node/mobile-miner.js`)، فوق مسارات التعدين HTTP/HTTPS الموجودة (`POST /mining/work`, `POST /mining/solution`). بلا Mainnet، بلا تغيير في Genesis أو الاقتصاد.

## ما يفعله

- يطلب مجالات nonce محدودة: 65,536 nonce لكل طلب، 1,048,576 كحد أقصى لكل مهمة، 16 مجال كحد أقصى.
- يعيد الاتصال بـ backoff أُسّي مع jitter، ومهلة لكل طلب، ويعتبر المهمة مسحوبة (withdrawn) إذا انتهت صلاحيتها.
- يحترم البطارية والشبكة عبر hooks محقونة (بدون قراءة عتاد حقيقي): يتوقف عند انخفاض البطارية أو فقدان الشبكة.
- لا polling محموم: فترة نوم قابلة للضبط بين المجالات.
- تسجيل حصة مع إعادة محاولة (idempotent: نفس الـnonce لا يُحتسب مرتين). كل حصة كتحمل `submissionId = sha256("snn-mining-submission-v1:" + jobId + ":" + nonce)` من `miningSubmissionId()` في `node/mining-job-contract.js`، وهو نفس المعرّف اللي كيستهلكو السيرفر، حيت إعادة إرسال نفس الحصة كتّعتابر duplicate ماشي حصة جديدة.
- `jobId` خاصو يكون نفس الهاش 64-حرف hex اللي كيستعملو عقد رسائل التعدين، وإلا الوحدة كترفض بـ`MOBILE_MINER_JOB_INVALID`.

## الاستخدام

```js
import { runMobileMiner } from "./node/mobile-miner.js";

const result = await runMobileMiner({
  url: "https://node.example:9443",
  jobId,
  header,
  target,
  expiresAt,
  signal: controller.signal,
  request: myTransport,   // (url, path, options) => { status, body }
  mineRange: async ({ header, target, nonceStart, nonceCount, signal }) => nonceOrNull,
  batteryLevel: () => 0.8,
  networkOnline: () => true,
  onStatus: (s) => console.log(s),
});
```

## الاختبارات

`tests/mobile-miner.test.js`: 8 اختبارات (طلب مجال، رفض مجال مكرر، حصة مكررة، معرّف الحصة لكل nonce، رفض jobId غير صالح، استنزاف البطارية، فقدان الشبكة، backoff).

`tests/network-flood-mining.test.js`: اختباران (إغراق `/status` كيرجع 429 والسيرفر كيبقى خدام، وإغراق طلبات `/mining/work` ما كيطيّحش السيرفر).
