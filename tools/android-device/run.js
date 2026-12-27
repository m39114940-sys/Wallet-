#!/usr/bin/env node
// Runs phone-resource-supervisor logic against a collected snapshot (or fixture).
// Usage: node tools/android-device/run.js --input snapshot.json [--out result.json]
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const args = process.argv.slice(2);
const inIdx = args.indexOf("--input");
const inputPath = inIdx >= 0 ? resolve(args[inIdx + 1]) : null;
const outIdx = args.indexOf("--out");
const outPath = outIdx >= 0 ? resolve(args[outIdx + 1]) : null;

if (!inputPath) {
  console.error("missing --input");
  process.exit(2);
}

const snapshot = JSON.parse(readFileSync(inputPath, "utf8"));

const { PhoneResourcePolicy } = await import(pathToFileURL(resolve("node/phone-resource-supervisor.js")).href);

const policy = new PhoneResourcePolicy({
  minBatteryLevel: 0.2,
  thermalStopState: "hot",
  maxWorkers: 2,
  reducedMaxWorkers: 1,
});

const resources = {
  availableMemoryBytes: snapshot.availableMemoryBytes ?? 0,
  cpuCount: snapshot.cpuCount ?? 1,
  batteryLevel: snapshot.batteryLevel ?? 0,
  charging: !!snapshot.charging,
  thermalState: snapshot.thermalState || "normal",
};

let decision;
try {
  decision = policy.evaluate(resources, 0, null);
} catch (err) {
  decision = { ok: false, decision: "pause", reason: String(err?.message || err), maxWorkers: 0 };
}

const result = {
  ranAt: new Date().toISOString(),
  input: inputPath,
  resources,
  decision,
  pause: decision.decision === "pause" || decision.stopAll === true,
  resume: !(decision.decision === "pause" || decision.stopAll === true),
};

if (outPath) {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(result, null, 2));
}
console.log(JSON.stringify(result, null, 2));
