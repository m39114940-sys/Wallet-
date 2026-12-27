#!/usr/bin/env node
// Collects real Android device signals over adb and writes a JSON snapshot.
// Usage: node tools/android-device/collect.js [--out path] [--serial SERIAL]
import { execFileSync } from "node:child_process";
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

function adb(args, serial) {
  const full = serial ? ["-s", serial, ...args] : args;
  try {
    return execFileSync("adb", full, { encoding: "utf8", timeout: 30000 });
  } catch (err) {
    return null;
  }
}

function parseBattery(text) {
  const level = (text.match(/level:\s*(\d+)/) || [])[1];
  const status = (text.match(/status:\s*(\d+)/) || [])[1];
  const charging = status === "2" || status === "5"; // charging or full
  return {
    batteryLevel: level ? Number(level) / 100 : null,
    charging,
    raw: text ? text.slice(0, 500) : null,
  };
}

function parseThermal(text) {
  let c = null;
  const m = text && text.match(/Temperature:\s*([\d.]+)/);
  if (m) c = Number(m[1]);
  else if (text && /^\s*\d+\s*$/.test(text)) {
    const n = Number(text.trim());
    c = n > 1000 ? n / 1000 : n; // millidegrees -> celsius
  }
  let state = "normal";
  if (c === null || !Number.isFinite(c)) state = "unavailable";
  else if (c >= 45) state = "critical";
  else if (c >= 40) state = "hot";
  else if (c >= 35) state = "warm";
  return { temperatureC: Number.isFinite(c) ? c : null, thermalState: state };
}

function parseMemory(text) {
  const m = text && text.match(/MemAvailable:\s*(\d+)\s*kB/i);
  return m ? Number(m[1]) * 1024 : null;
}

function parseCores(text) {
  const m = text && text.match(/^(\d+)/m);
  return m ? Number(m[1]) : null;
}

function main() {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf("--out");
  const outPath = outIdx >= 0 && args[outIdx + 1] ? resolve(args[outIdx + 1]) : resolve("android-device-snapshot.json");
  const serialIdx = args.indexOf("--serial");
  const serial = serialIdx >= 0 ? args[serialIdx + 1] : null;

  const batteryText = adb(["shell", "dumpsys", "battery"], serial);
  const thermalText = adb(["shell", "cat", "/sys/class/thermal/thermal_zone0/temp"], serial);
  const memText = adb(["shell", "cat", "/proc/meminfo"], serial);
  const cpuText = adb(["shell", "nproc"], serial);

  const battery = parseBattery(batteryText || "");
  const thermal = parseThermal(thermalText || "");
  const availableMemoryBytes = parseMemory(memText || "");
  const cpuCount = parseCores(cpuText || "");

  const snapshot = {
    collectedAt: new Date().toISOString(),
    serial: serial || "default",
    adbAvailable: batteryText !== null || thermalText !== null || memText !== null || cpuText !== null,
    temperatureC: thermal.temperatureC,
    thermalState: thermal.thermalState,
    batteryLevel: battery.batteryLevel,
    charging: battery.charging,
    availableMemoryBytes,
    cpuCount,
    raw: { battery: battery.raw },
  };

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(snapshot, null, 2));
  console.log(JSON.stringify(snapshot, null, 2));
}

main();
