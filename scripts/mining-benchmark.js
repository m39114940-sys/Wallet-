// Mining throughput benchmark for CI. Measures how many proof-of-work nonces the
// cooperative miner checks per second on the runner, so the readiness report has a
// number instead of a guess. No network, no devices, no Mainnet.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { mineAsync } from "../chain/pow.js";

const chainId = "snn-mining-benchmark";
// One hit per ~65k hashes: hard enough to be realistic, easy enough for one CI run.
const target = 1n << 240n;
const header = {
  chainId,
  height: 1000,
  parentHash: "11".repeat(32),
  merkleRoot: "22".repeat(32),
  timestamp: 1_700_000_000_000,
  target,
  nonce: 0,
};

async function runOnce(maxAttempts) {
  const started = process.hrtime.bigint();
  let solved = false;
  try {
    await mineAsync(header, { maxAttempts, chunkSize: 8_192 });
    solved = true;
  } catch (error) {
    if (error?.code !== "POW_NOT_FOUND") throw error;
  }
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  return {
    attempts: maxAttempts,
    solved,
    elapsedMs: Number(elapsedMs.toFixed(2)),
    noncesPerSecond: Math.round(maxAttempts / (elapsedMs / 1000)),
  };
}

async function main() {
  // Warm up so the first measurement does not pay for JIT compilation.
  await runOnce(20_000);
  const runs = [];
  for (let i = 0; i < 3; i += 1) runs.push(await runOnce(200_000));
  const sorted = [...runs].sort((a, b) => a.noncesPerSecond - b.noncesPerSecond);
  const median = sorted[1].noncesPerSecond;

  const report = {
    benchmark: "mining-workhash",
    chainId,
    target: target.toString(16),
    runs,
    medianNoncesPerSecond: median,
    checks: {
      positiveThroughput: median > 0,
      allRunsCompleted: runs.every((run) => Number.isFinite(run.noncesPerSecond)),
    },
  };
  const outPath = resolve(process.argv[2] ?? "artifacts/mining-benchmark-report.json");
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
  if (!Object.values(report.checks).every(Boolean)) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
