# تعدين الهواتف (Mobile Miner)

**الحالة:** منفَّذ كوحدة قابلة للاختبار (`node/mobile-miner.js`)، فوق مسارات التعدين HTTP/HTTPS الموجودة (`POST /mining/work`, `POST /mining/solution`). بلا Mainnet، بلا تغيير في Genesis أو الاقتصاد.

## ما يفعله

- يطلب مجالات nonce محدودة: 65,536 nonce لكل طلب، 1,048,576 كحد أقصى لكل مهمة، 16 مجال كحد أقصى.
- يعيد الاتصال بـ backoff أُسّي مع jitter، ومهلة لكل طلب، ويعتبر المهمة مسحوبة (withdrawn) إذا انتهت صلاحيتها.
- يحترم البطارية والشبكة عبر hooks محقونة (بدون قراءة عتاد حقيقي): يتوقف عند انخفاض البطارية أو فقدان الشبكة.
- لا polling محموم: فترة نوم قابلة للضبط بين المجالات.
- تسجيل حصة مع إعادة محاولة (idempotent: نفس الـnonce لا يُحتسب مرتين).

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

`tests/mobile-miner.test.js`: 6 اختبارات (طلب مجال، رفض مجال مكرر، حصة مكررة، استنزاف البطارية، فقدان الشبكة، backoff).
