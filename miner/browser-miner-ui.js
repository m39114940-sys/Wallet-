const start = document.querySelector("#start");
const stop = document.querySelector("#stop");
const status = document.querySelector("#status");
const detail = document.querySelector("#detail");
const deviceInfo = document.querySelector("#device-info");
const attempts = document.querySelector("#attempts");
const chunk = document.querySelector("#chunk");
let worker = null;
let startPending = false;
let battery = null;
let batteryStopHandler = null;
let deviceCompatible = true;
let autoPausedForBackground = false;

function getTabMinerId() {
  try {
    const existing = sessionStorage.getItem("smartnode-miner-id");
    if (typeof existing === "string" && /^[0-9a-f]{32}$/.test(existing)) return existing;
  } catch {}
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const id = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  try { sessionStorage.setItem("smartnode-miner-id", id); } catch {}
  return id;
}

function show(message, extra = "") {
  status.textContent = message;
  if (extra) detail.textContent = extra;
}

function deviceProfile() {
  const platform = navigator.userAgentData?.platform || navigator.platform || "غير معروف";
  const cores = Number.isSafeInteger(navigator.hardwareConcurrency) ? navigator.hardwareConcurrency : null;
  const memory = Number.isFinite(navigator.deviceMemory) ? navigator.deviceMemory : null;
  const connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
  const saveData = connection?.saveData === true;
  const slowNetwork = ["slow-2g", "2g"].includes(connection?.effectiveType);
  const lowCompute = (cores !== null && cores <= 2) || (memory !== null && memory <= 2);
  const highCompute = cores !== null && cores >= 8 && memory !== null && memory >= 6;
  const tier = lowCompute || saveData || slowNetwork ? "low" : highCompute ? "high" : "balanced";
  return { platform, cores, memory, saveData, slowNetwork, tier };
}

async function inspectDevice() {
  const profile = deviceProfile();
  const required = {
    secureContext: globalThis.isSecureContext === true,
    webCrypto: Boolean(globalThis.crypto?.subtle),
    bigInt: typeof BigInt === "function",
    workers: typeof Worker === "function",
    fetch: typeof fetch === "function",
  };
  let batteryText = "حالة البطارية غير متاحة من هذا المتصفح";
  try {
    if (typeof navigator.getBattery === "function") {
      battery = await navigator.getBattery();
      const percent = Math.round(battery.level * 100);
      batteryText = `البطارية ${percent}% — ${battery.charging ? "قيد الشحن" : "غير موصولة بالشاحن"}`;
      battery.addEventListener("levelchange", () => {
        if (!worker) start.disabled = !deviceCompatible || (battery.level <= 0.10 && !battery.charging);
      });
    }
  } catch {
    batteryText = "تعذر قراءة حالة البطارية؛ سيعمل التعدين بإعداد محافظ";
  }
  const missing = Object.entries(required).filter(([key, value]) => !value).map(([key]) => key);
  const parts = [
    `النظام/المنصة: ${profile.platform} (معلومة تعريفية وليست شرط توافق)`,
    `فئة الأداء: ${profile.tier === "low" ? "منخفضة" : profile.tier === "high" ? "مرتفعة تقديرياً" : "متوسطة تقديرياً"}`,
    `المعالجات المنطقية: ${profile.cores ?? "غير معروفة"}`,
    `الذاكرة التقريبية: ${profile.memory ? profile.memory + " GB" : "غير معروفة"}`,
    batteryText,
    `حفظ البيانات: ${profile.saveData ? "مفعّل" : "غير مفعّل/غير مدعوم"}`,
    `الاتصال: ${profile.slowNetwork ? "بطيء" : "غير مصنف كبطيء"}`,
    `استئناف العمل: ${globalThis.indexedDB ? "التخزين المحلي متاح" : "غير متاح؛ قد يضيع التقدم عند الانقطاع"}`,
  ];
  deviceInfo.textContent = parts.join(" • ");
  if (missing.length) {
    deviceCompatible = false;
    start.disabled = true;
    show("هذا الجهاز أو المتصفح لا يستوفي متطلبات التشغيل.", `المتطلبات الناقصة: ${missing.join(", ")}. لا نطلب أذونات كاميرا أو موقع أو ميكروفون؛ التعدين لا يحتاجها.`);
  }
  if (battery && battery.level <= 0.10 && !battery.charging) {
    start.disabled = true;
    show("التعدين متوقف لحماية البطارية.", "اشحن الجهاز قبل البدء.");
  }
  if (profile.tier === "low") {
    attempts.value = "10000";
    chunk.value = "32";
  } else if (profile.tier === "balanced") {
    attempts.value = "10000";
    chunk.value = "64";
  } else {
    attempts.value = "50000";
    chunk.value = "128";
  }
  if (!globalThis.indexedDB) {
    detail.textContent = "التعدين ممكن، لكن الاستئناف بعد إغلاق المتصفح غير مضمون لأن IndexedDB غير متاح.";
  }
  return profile;
}

const profilePromise = inspectDevice();

function cleanup() {
  worker?.terminate();
  worker = null;
  start.disabled = !deviceCompatible || Boolean(battery && battery.level <= 0.10 && !battery.charging);
  stop.disabled = true;
  if (battery && batteryStopHandler) battery.removeEventListener("levelchange", batteryStopHandler);
  batteryStopHandler = null;
  if (autoPausedForBackground && !document.hidden) {
    autoPausedForBackground = false;
    start.click();
  }
}

start.addEventListener("click", async () => {
  if (worker || startPending) return;
  startPending = true;
  try {
  const profile = await profilePromise;
  // The tab may have been backgrounded while asynchronous capability checks ran.
  // Do not start CPU work in the background; the visibility handler resumes it.
  if (document.hidden) {
    autoPausedForBackground = true;
    show("أوقفنا بدء التعدين مؤقتاً لأن الصفحة أصبحت في الخلفية.", "سيبدأ التعدين عند العودة إلى الصفحة إذا بقي الجهاز متوافقاً.");
    return;
  }
  if (battery && battery.level <= 0.10 && !battery.charging) {
    show("التعدين متوقف لحماية البطارية.", "اشحن الجهاز قبل البدء.");
    return;
  }
  if (!globalThis.crypto?.subtle || typeof BigInt !== "function" || typeof Worker !== "function" || !globalThis.isSecureContext) {
    show("هذا المتصفح لا يدعم متطلبات التعدين.", "يلزم HTTPS وWeb Crypto وBigInt وModule Workers.");
    return;
  }
  try {
    worker = new Worker("/browser-miner-worker.js", { type: "module", name: "smartnode-miner" });
  } catch {
    show("تعذر تشغيل عامل التعدين.", "قد لا يدعم المتصفح Module Workers. لم يتم تغيير إعدادات الأمان.");
    worker = null;
    return;
  }
  start.disabled = true;
  stop.disabled = false;
  show("جارٍ الاتصال بعقدة التعدين…", "يستخدم الجهاز عاملاً واحداً فقط لتجنب الضغط المفرط على الهاتف.");
  worker.onmessage = ({ data }) => {
    if (data.state === "mining") show(`جارٍ التعدين على الارتفاع ${data.height}`, `معرّف المهمة: ${data.jobId}`);
    else if (data.state === "progress") show(`جارٍ البحث… ${data.attempts.toLocaleString()} محاولة — ${Number(data.hashRate || 0).toLocaleString()} hash/s`, "معدل تقريبي مقاس على هذا الجهاز؛ قد يتغير مع الحرارة والطاقة وحالة النظام.");
    else if (data.state === "accepted") show("قُبل الحل محلياً", `الارتفاع ${data.height} — nonce: ${data.nonce}. هذا ليس اعتماداً نهائياً.`);
    else if (data.state === "resume_pending_solution") show("استعادة حل سابق غير مكتمل الإرسال…", "سيعاد إرسال نفس الحل بمعرّف المهمة نفسه، وليس إنشاء حل جديد.");
    else if (data.state === "checkpoint_unavailable") show("التعدين مستمر دون ضمان حفظ التقدم.", "تعذر حفظ نقطة الاستئناف. قد يعاد جزء من العمل بعد الانقطاع.");
    else if (data.state === "job_expired") show("انتهت صلاحية المهمة؛ ننتظر مهمة جديدة.");
    else if (data.state === "stale_job") show("المهمة قديمة؛ ننتظر المهمة التالية.");
    else if (data.state === "rate_limited") show("تم تحديد سرعة الطلبات؛ ننتظر قبل إعادة المحاولة.");
    else if (data.state === "reconnecting") show("انقطع الاتصال مؤقتاً؛ ستتم إعادة المحاولة تدريجياً.");
    else if (data.state === "submission_unknown") show("نتيجة إرسال الحل غير مؤكدة.", "لن نبدأ مهمة جديدة قبل توضيح نتيجة هذا الحل؛ قد يكون الخادم قبله قبل انقطاع الرد.");
    else if (data.state === "error") show(`توقف بسبب خطأ: ${data.code}`, data.message);
    else if (data.state === "stopped") cleanup();
  };
  worker.onerror = () => {
    show("حدث خطأ في عامل التعدين.");
    cleanup();
  };
  worker.postMessage({
    type: "start",
    baseUrl: location.origin,
    minerId: getTabMinerId(),
    pollIntervalMs: profile.tier === "low" ? 5000 : 2500,
    maxAttempts: Number(attempts.value),
    chunkSize: Number(chunk.value),
  });
  if (battery) {
    batteryStopHandler = () => {
      if (battery.level <= 0.10 && !battery.charging && worker) {
        worker.postMessage({ type: "stop" });
        show("أوقفنا التعدين لأن البطارية وصلت إلى 10%.", "يمكنك استئنافه بعد الشحن؛ ستبقى نقطة الحفظ متاحة ما دام المتصفح لم يمسح بياناته.");
      }
      if (!worker) start.disabled = !deviceCompatible || (battery.level <= 0.10 && !battery.charging);
    };
    battery.addEventListener("levelchange", batteryStopHandler);
  }
  } finally {
    startPending = false;
  }
});

stop.addEventListener("click", () => {
  if (worker) worker.postMessage({ type: "stop" });
  show("جارٍ إيقاف التعدين بأمان…");
});

document.addEventListener("visibilitychange", () => {
  if (document.hidden && worker) {
    autoPausedForBackground = true;
    worker.postMessage({ type: "stop" });
    show("أوقفنا التعدين مؤقتاً لأن الصفحة أصبحت في الخلفية.", "سيُحفظ آخر موضع مكتمل، ويستأنف عند العودة إذا بقيت المهمة صالحة.");
  } else if (!document.hidden && autoPausedForBackground && !worker) {
    autoPausedForBackground = false;
    start.click();
  }
});

window.addEventListener("pagehide", () => worker?.terminate());
