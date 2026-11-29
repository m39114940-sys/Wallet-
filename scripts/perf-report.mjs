// Runs the ledger and record-log measurements several times and writes a JSON report and a static HTML page.
// Usage: node scripts/perf-report.mjs [transfers=500] [repeats=5] [outDir=docs/perf]
// Not part of npm test. Numbers depend on the machine, so the report records the hardware it ran on.
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, cpus, totalmem, release, arch, type } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { Ledger } from "../js/ledger.js";
import { RecordLog } from "../js/record-log.js";
import { makeAccount, signedTransfer } from "../tests/helpers.js";

const N = Number(process.argv[2] ?? 500);
const REPEATS = Number(process.argv[3] ?? 5);
const OUT = process.argv[4] ?? "docs/perf";
if (!Number.isSafeInteger(N) || N < 1 || !Number.isSafeInteger(REPEATS) || REPEATS < 1) {
  console.error("transfers and repeats must be positive integers");
  process.exit(1);
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const summary = (xs) => ({ median: round(median(xs)), min: round(Math.min(...xs)), max: round(Math.max(...xs)), runs: xs.length });
const round = (x) => Math.round(x * 1000) / 1000;

// Build signed transfers outside the timed section, so only ledger work is measured.
async function signedBatch() {
  const sender = await makeAccount();
  const receiver = await makeAccount();
  const ledger = new Ledger();
  ledger.genesisMint(sender.address, 10n ** 12n);
  const txs = [];
  for (let n = 0; n < N; n++) txs.push(await signedTransfer(sender, receiver.address, "0.000001", n));
  return { ledger, txs };
}

const results = { apply_ms_per_tx: [], replay_ms_total: [], record_append_ms_per_record: [], record_reopen_ms: [] };

for (let r = 0; r < REPEATS; r++) {
  const { ledger, txs } = await signedBatch();
  let t = performance.now();
  for (const tx of txs) await ledger.transfer(tx);
  results.apply_ms_per_tx.push((performance.now() - t) / N);

  const snapshot = JSON.parse(JSON.stringify(ledger.toJSON()));
  t = performance.now();
  await Ledger.fromSnapshot(snapshot);
  results.replay_ms_total.push(performance.now() - t);

  const dir = mkdtempSync(join(tmpdir(), "snn-perf-"));
  try {
    const log = new RecordLog(dir);
    t = performance.now();
    for (const tx of txs) log.append({ from: tx.from, to: tx.to, amount: tx.amount, nonce: tx.nonce });
    results.record_append_ms_per_record.push((performance.now() - t) / N);
    t = performance.now();
    new RecordLog(dir);
    results.record_reopen_ms.push(performance.now() - t);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const report = {
  generated_at: new Date().toISOString(),
  transfers_per_run: N,
  repeats: REPEATS,
  machine: {
    os: `${type()} ${release()}`,
    arch: arch(),
    cpu: cpus()[0]?.model ?? "unknown",
    cores: cpus().length,
    memory_gb: round(totalmem() / 1024 ** 3),
    node: process.version,
  },
  metrics: Object.fromEntries(Object.entries(results).map(([k, v]) => [k, summary(v)])),
  note: "Measured on one machine. Not a full-block measurement and not a network measurement.",
};

mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, "results.json"), JSON.stringify(report, null, 2) + "\n");

const rows = Object.entries(report.metrics)
  .map(([k, v]) => `<tr><td>${k}</td><td>${v.median}</td><td>${v.min}</td><td>${v.max}</td><td>${v.runs}</td></tr>`)
  .join("\n");
const html = `<!doctype html>
<html lang="ar" dir="rtl"><meta charset="utf-8"><title>SNN: قياس الأداء</title>
<style>body{font-family:system-ui,sans-serif;max-width:860px;margin:2rem auto;padding:0 1rem;color:#222}
table{border-collapse:collapse;width:100%}td,th{border:1px solid #ccc;padding:.4rem .6rem;text-align:start}
th{background:#f4f4f4}code{background:#f4f4f4;padding:0 .2rem}</style>
<h1>قياس الأداء</h1>
<p>${report.note}</p>
<p>توليد: <code>${report.generated_at}</code> · معاملات لكل تشغيل: ${report.transfers_per_run} · تكرارات: ${report.repeats}</p>
<p>الجهاز: ${report.machine.cpu} · ${report.machine.cores} نواة · ${report.machine.memory_gb} GB · ${report.machine.node} · ${report.machine.os}</p>
<table><tr><th>المقياس</th><th>الوسيط</th><th>الأدنى</th><th>الأعلى</th><th>التشغيلات</th></tr>
${rows}
</table>
<p>الوحدات: زمن المعاملة والسجل بالمللي ثانية لكل عنصر، وزمن الإعادة والفتح بالمللي ثانية للعملية كلها.</p>
</html>
`;
writeFileSync(join(OUT, "dashboard.html"), html);
console.log(`wrote ${join(OUT, "results.json")} and ${join(OUT, "dashboard.html")}`);
