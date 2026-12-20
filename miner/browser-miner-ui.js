const start = document.querySelector("#start");
const stop = document.querySelector("#stop");
const status = document.querySelector("#status");
const detail = document.querySelector("#detail");
const attempts = document.querySelector("#attempts");
const chunk = document.querySelector("#chunk");
let worker = null;

function show(message, extra = "") {
  status.textContent = message;
  if (extra) detail.textContent = extra;
}
start.addEventListener("click", () => {
  if (worker) return;
  if (!globalThis.crypto?.subtle || typeof BigInt !== "function" || typeof Worker !== "function") {
    show("هذا المتصفح لا يدعم متطلبات التعدين.", "يلزم Web Crypto وBigInt وModule Workers. حدّث المتصفح إن كان ذلك متاحاً.");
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
  show("جارٍ الاتصال بعقدة التعدين…");
  worker.onmessage = ({ data }) => {
    if (data.state === "mining") show(`جارٍ التعدين على الارتفاع ${data.height}`, `معرّف المهمة: ${data.jobId}`);
    else if (data.state === "progress") show(`جارٍ البحث… ${data.attempts.toLocaleString()} محاولة`);
    else if (data.state === "accepted") show("قُبل الحل محلياً", `الارتفاع ${data.height} — nonce: ${data.nonce}. هذا ليس اعتماداً نهائياً.`);
    else if (data.state === "job_expired") show("انتهت صلاحية المهمة؛ ننتظر مهمة جديدة.");
    else if (data.state === "stale_job") show("المهمة قديمة؛ ننتظر المهمة التالية.");
    else if (data.state === "rate_limited") show("تم تحديد سرعة الطلبات؛ ننتظر قبل إعادة المحاولة.");
    else if (data.state === "reconnecting") show("انقطع الاتصال مؤقتاً؛ ستتم إعادة المحاولة تدريجياً.");
    else if (data.state === "submission_unknown") show("نتيجة إرسال الحل غير مؤكدة؛ لن نعيد إرسال الطلب نفسه حمايةً من التكرار.");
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
    pollIntervalMs: 2000,
    maxAttempts: Number(attempts.value),
    chunkSize: Number(chunk.value),
  });
});
stop.addEventListener("click", () => {
  if (worker) worker.postMessage({ type: "stop" });
  show("جارٍ إيقاف التعدين بأمان…");
});
function cleanup() {
  worker?.terminate();
  worker = null;
  start.disabled = false;
  stop.disabled = true;
}
window.addEventListener("pagehide", () => worker?.terminate());
