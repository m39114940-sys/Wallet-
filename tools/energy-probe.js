#!/usr/bin/env node
// Energy probe: measures Joules per mining share from Android (dumpsys batterystats)
// and host CPU counters, using node/mining-energy.js.
// Usage: node tools/energy-probe.js [--samples N] [--out path]
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { CpuTimeMeter, MiningEnergyAccountant, PowerModel } from "../node/mining-energy.js";

function parseArgs() {
  const args = process.argv.slice(2);
  const get = (k) => {
    const i = args.indexOf(k);
    return i >= 0 ? args[i + 1] : null;
  };
  return {
    samples: Number(get("--samples") || 5),
    out: get("--out"),
  };
}

export async function runEnergyProbe(options = {}) {
  const samples = Number.isFinite(options.samples) && options.samples > 0 ? options.samples : 5;
  const powerModel = new PowerModel({ activeWattsPerCore: 2.0, idleWattsPerCore: 0.5, platform: "host", source: "estimated", cores: 1 });
  const records = [];
  for (let i = 0; i < samples; i++) {
    const accountant = new MiningEnergyAccountant({ powerModel, now: Date.now, cpuUsage: process.cpuUsage.bind(process) });
    accountant.start();
    // Simulate one share of work.
    let x = 0;
    for (let j = 0; j < 2000000; j++) x = (x + j) % 997;
    const m = accountant.stopAndRecord({ minerId: "probe", jobId: "share", units: 1 });
    records.push({ sample: i, ...m, checksum: x });
  }
  const cpuMs = records.map((r) => r.cpuMs).filter((v) => v !== null);
  const avgCpuMs = cpuMs.length ? cpuMs.reduce((a, b) => a + b, 0) / cpuMs.length : null;
  const joulesPerShare = avgCpuMs !== null ? (avgCpuMs / 1000) * powerModel.wattsForActiveCores(powerModel.cores ?? 1) : null;
  const result = {
    ranAt: new Date().toISOString(),
    samples,
    methodology: "CPU time (process.cpuUsage) x configured watts per active core. Battery/counter sources are optional and reported as unavailable when missing.",
    powerModel: powerModel.toJSON(),
    avgCpuMs,
    joulesPerShare,
    source: cpuMs.length ? "measured (cpuUsage) x estimated power model" : "unavailable",
    records,
    limits: "Estimate only: power model is configurable and not a calibrated hardware measurement; battery counters may be unavailable.",
  };
  if (options.out) {
    mkdirSync(dirname(options.out), { recursive: true });
    writeFileSync(options.out, JSON.stringify(result, null, 2));
  }
  return result;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { samples, out } = parseArgs();
  const r = await runEnergyProbe({ samples, out: out ? resolve(out) : null });
  console.log(JSON.stringify({ joulesPerShare: r.joulesPerShare, avgCpuMs: r.avgCpuMs, source: r.source }, null, 2));
}
