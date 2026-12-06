// Measures the complete Testnet SNN block-validation path with real quorum certificates.
// Run: node scripts/bench-block.mjs [blocks=100] [repeats=3] [outDir=docs/perf]
// Not part of npm test. Uses a temporary four-validator network; no real network or funds are touched.
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, cpus, totalmem, release, arch, type } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { makeAccount, signedTransfer } from "../tests/helpers.js";
import { initNetwork } from "../node/tools.js";
import {
  applyCommitted,
  buildBlock,
  genesisBlock,
  genesisState,
  voteMessage,
} from "../chain/core.js";
import { signText } from "../chain/crypto.js";

const BLOCKS = Number(process.argv[2] ?? 100);
const REPEATS = Number(process.argv[3] ?? 3);
const OUT = process.argv[4] ?? "docs/perf";
if (!Number.isSafeInteger(BLOCKS) || BLOCKS < 1 || !Number.isSafeInteger(REPEATS) || REPEATS < 1) {
  console.error("blocks and repeats must be positive integers");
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
  runs: values.length,
});

async function runOnce(runIndex) {
  const dir = mkdtempSync(join(tmpdir(), "snn-block-bench-"));
  try {
    const chainId = `snn-benchmark-${runIndex}`;
    const sender = await makeAccount(chainId);
    const receiver = await makeAccount(chainId);
    const { genesis, validators } = await initNetwork(dir, chainId, [sender.address, receiver.address]);
    const signers = validators.slice(0, 3);
    const txs = [];
    for (let nonce = 0; nonce < BLOCKS; nonce++) {
      txs.push(await signedTransfer(sender, receiver.address, "0.000001", nonce));
    }

    const blocks = [];
    let parent = genesisBlock(genesis);
    for (let index = 0; index < BLOCKS; index++) {
      const block = buildBlock({
        height: index + 1,
        timestamp: parent.timestamp + 1,
        prevHash: parent.hash,
        txs: [txs[index]],
      });
      const message = voteMessage(chainId, "precommit", block.height, 0, block.hash);
      const signatures = [];
      for (const validator of signers) {
        signatures.push({
          validator: validator.publicKey,
          signature: await signText(validator.privateKeyDer, message),
        });
      }
      blocks.push({ ...block, certificate: { round: 0, signatures } });
      parent = block;
    }

    let state = genesisState(genesis);
    parent = genesisBlock(genesis);
    const started = performance.now();
    for (const block of blocks) {
      state = await applyCommitted(state, block, parent, genesis);
      parent = block;
    }
    return performance.now() - started;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const elapsed = [];
for (let run = 0; run < REPEATS; run++) elapsed.push(await runOnce(run));
const blockMs = elapsed.map((total) => total / BLOCKS);
const txPerSecond = elapsed.map((total) => (BLOCKS / total) * 1000);
const report = {
  generated_at: new Date().toISOString(),
  blocks_per_run: BLOCKS,
  transactions_per_block: 1,
  repeats: REPEATS,
  validation_scope: [
    "quorum certificate verification (3 of 4 equal-weight validators)",
    "block hash, Merkle root, timestamp and block-shape checks",
    "state cloning and SNN transfer signature/nonce/balance validation",
    "state transition for sequential Testnet blocks",
  ],
  excluded_scope: [
    "Hybrid PoW mining/verification",
    "EVM transactions and state roots",
    "HTTP/TLS gossip, consensus-round latency and disk persistence",
    "block-size and serialized wire-byte limits",
  ],
  machine: {
    os: `${type()} ${release()}`,
    arch: arch(),
    cpu: cpus()[0]?.model ?? "unknown",
    cores: cpus().length,
    memory_gb: round(totalmem() / 1024 ** 3),
    node: process.version,
  },
  metrics: {
    total_validation_ms: summarize(elapsed),
    validation_ms_per_block: summarize(blockMs),
    blocks_per_second: summarize(txPerSecond),
  },
  note: "Synthetic local Testnet workload; compare only with results from documented hardware and identical parameters. Not a Mainnet capacity claim.",
};

mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, "full-block-results.json"), JSON.stringify(report, null, 2) + "\n");
const rows = Object.entries(report.metrics)
  .map(([name, value]) => `<tr><td>${name}</td><td>${value.median}</td><td>${value.min}</td><td>${value.max}</td><td>${value.runs}</td></tr>`)
  .join("\n");
const html = `<!doctype html>
<html lang="ar" dir="rtl"><meta charset="utf-8"><title>SNN: قياس التحقق من الكتل</title>
<style>body{font-family:system-ui,sans-serif;max-width:900px;margin:2rem auto;padding:0 1rem}
table{border-collapse:collapse;width:100%}td,th{border:1px solid #bbb;padding:.5rem;text-align:start}
th{background:#eee}</style>
<h1>قياس التحقق من الكتل</h1>
<p>${report.note}</p>
<p>عدد الكتل: ${BLOCKS} · المعاملات في كل كتلة: 1 · التكرارات: ${REPEATS}</p>
<p>المعالج: ${report.machine.cpu} · الأنوية: ${report.machine.cores} · الذاكرة: ${report.machine.memory_gb} GB · Node: ${report.machine.node}</p>
<table><tr><th>المقياس</th><th>الوسيط</th><th>الأدنى</th><th>الأعلى</th><th>التكرارات</th></tr>${rows}</table>
<h2>ما يشمله القياس</h2><ul>${report.validation_scope.map((x) => `<li>${x}</li>`).join("")}</ul>
<h2>ما لا يشمله القياس</h2><ul>${report.excluded_scope.map((x) => `<li>${x}</li>`).join("")}</ul>
</html>`;
writeFileSync(join(OUT, "full-block-dashboard.html"), html);
console.log(`wrote ${join(OUT, "full-block-results.json")} and ${join(OUT, "full-block-dashboard.html")}`);
