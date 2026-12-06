// Measures exact UTF-8 JSON body size for signed SNN blocks with real quorum certificates.
// Run: node scripts/bench-block-size.mjs [repeats=3] [outDir=docs/perf/block-size]
// Standalone only. Uses temporary Testnet keys/Genesis; no real network or funds are touched.
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, cpus, totalmem, release, arch, type } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { initNetwork } from "../node/tools.js";
import { makeAccount, signedTransfer } from "../tests/helpers.js";
import {
  applyCommitted,
  buildBlock,
  genesisBlock,
  genesisState,
  voteMessage,
} from "../chain/core.js";
import { signText } from "../chain/crypto.js";

const REPEATS = Number(process.argv[2] ?? 3);
const OUT = process.argv[3] ?? "docs/perf/block-size";
const BLOCK_COUNTS = [1, 10, 25, 50, 100, 250];
if (!Number.isSafeInteger(REPEATS) || REPEATS < 1 || REPEATS > 10) {
  console.error("repeats must be an integer from 1 to 10");
  process.exit(1);
}

const round = (n) => Math.round(n * 1000) / 1000;
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const summarize = (values) => ({
  median: round(median(values)),
  min: round(Math.min(...values)),
  max: round(Math.max(...values)),
  samples: values.length,
});

async function runOnce(runIndex) {
  const dir = mkdtempSync(join(tmpdir(), "snn-block-size-"));
  try {
    const chainId = `snn-block-size-${runIndex}-${Date.now()}`;
    const sender = await makeAccount(chainId);
    const receiver = await makeAccount(chainId);
    const { genesis, validators } = await initNetwork(dir, chainId, [sender.address, receiver.address]);
    const signers = validators.slice(0, 3);
    const parent = genesisBlock(genesis);
    const results = [];

    for (const txCount of BLOCK_COUNTS) {
      const txs = [];
      for (let nonce = 0; nonce < txCount; nonce++) {
        txs.push(await signedTransfer(sender, receiver.address, "0.000001", nonce));
      }
      const block = buildBlock({
        height: 1,
        timestamp: parent.timestamp + 1,
        prevHash: parent.hash,
        txs,
      });
      const message = voteMessage(chainId, "precommit", block.height, 0, block.hash);
      const signatures = [];
      for (const validator of signers) {
        signatures.push({
          validator: validator.publicKey,
          signature: await signText(validator.privateKeyDer, message),
        });
      }
      const certified = { ...block, certificate: { round: 0, signatures } };

      // Verify that the measured payload is a valid committed Testnet block, not just arbitrary JSON.
      await applyCommitted(genesisState(genesis), certified, parent, genesis);
      const serialized = JSON.stringify(certified);
      const blockBytes = Buffer.byteLength(serialized, "utf8");
      const transactionBytes = block.txs.reduce(
        (sum, tx) => sum + Buffer.byteLength(JSON.stringify(tx), "utf8"),
        0,
      );
      results.push({
        transactions: txCount,
        serialized_block_bytes: blockBytes,
        transaction_json_bytes: transactionBytes,
        block_overhead_bytes: blockBytes - transactionBytes,
        bytes_per_transaction_in_block: blockBytes / txCount,
      });
    }
    return results;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const started = performance.now();
const runs = [];
for (let run = 0; run < REPEATS; run++) runs.push(await runOnce(run));
const rows = BLOCK_COUNTS.map((transactions, index) => {
  const samples = runs.map((run) => run[index]);
  return {
    transactions,
    serialized_block_bytes: summarize(samples.map((sample) => sample.serialized_block_bytes)),
    transaction_json_bytes: summarize(samples.map((sample) => sample.transaction_json_bytes)),
    block_overhead_bytes: summarize(samples.map((sample) => sample.block_overhead_bytes)),
    bytes_per_transaction_in_block: summarize(samples.map((sample) => sample.bytes_per_transaction_in_block)),
  };
});
const report = {
  generated_at: new Date().toISOString(),
  elapsed_benchmark_ms: round(performance.now() - started),
  workload: {
    validators: 4,
    quorum_signatures_per_block: 3,
    transaction_type: "signed native SNN transfer",
    transaction_counts_per_block: BLOCK_COUNTS,
    repeats: REPEATS,
  },
  serialization: {
    measured: "Buffer.byteLength(JSON.stringify(certifiedBlock), 'utf8')",
    represents: "JSON request body bytes before HTTP/TLS framing",
    includes: ["block fields", "signed transaction objects", "Merkle/hash fields", "three real validator quorum signatures"],
    excludes: ["HTTP headers/framing", "TLS record overhead", "compression", "EVM transactions and payloads"],
  },
  machine: {
    os: `${type()} ${release()}`,
    arch: arch(),
    cpu: cpus()[0]?.model ?? "unknown",
    cores: cpus().length,
    memory_gb: round(totalmem() / 1024 ** 3),
    node: process.version,
  },
  results: rows,
  note: "Local synthetic Testnet measurement for native SNN transfers only. It does not establish a safe block-size limit or Mainnet capacity.",
};

mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, "block-size-results.json"), JSON.stringify(report, null, 2) + "\n");
const htmlRows = rows.map((row) =>
  `<tr><td>${row.transactions}</td><td>${row.serialized_block_bytes.median}</td><td>${row.block_overhead_bytes.median}</td><td>${row.bytes_per_transaction_in_block.median.toFixed(1)}</td></tr>`,
).join("\n");
const html = `<!doctype html>
<html lang="ar" dir="rtl"><meta charset="utf-8"><title>SNN: أحجام الكتل</title>
<style>body{font-family:system-ui,sans-serif;max-width:900px;margin:2rem auto;padding:0 1rem}
table{border-collapse:collapse;width:100%}td,th{border:1px solid #bbb;padding:.5rem;text-align:start}
th{background:#eee}</style>
<h1>قياس حجم كتل SNN المتسلسلة</h1>
<p>${report.note}</p>
<p>المدققون: 4 · توقيعات الشهادة: 3 · التكرارات: ${REPEATS}</p>
<table><tr><th>المعاملات</th><th>حجم JSON للكتلة (بايت)</th><th>حجم الحقول الإضافية (بايت)</th><th>متوسط بايت/معاملة</th></tr>${htmlRows}</table>
<p>القياس يشمل الكتلة والمعاملات وشهادات النصاب، ولا يشمل رؤوس HTTP أو تغليف TLS.</p>
</html>`;
writeFileSync(join(OUT, "block-size-dashboard.html"), html);
console.log(`wrote ${join(OUT, "block-size-results.json")} and ${join(OUT, "block-size-dashboard.html")}`);
