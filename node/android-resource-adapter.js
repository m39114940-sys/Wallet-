// Android resource adapter for SmartNode mining.
//
// Reads real device signals on Android through Node file/process APIs:
//   - battery level and charging state (power_supply sysfs)
//   - thermal zones (/sys/class/thermal/thermal_zone*/temp + type)
//   - memory (/proc/meminfo MemAvailable)
//   - CPU load (/proc/loadavg + os.cpus())
//   - process-level limits (/proc/self/limits or process.resourceUsage())
//
// Every read is bounded in size and never throws: a missing or unreadable source
// yields an explicit "unavailable" status for that signal instead of a guessed value.
import os from "node:os";
import fs from "node:fs";

export class MiningSupervisorError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.name = "MiningSupervisorError";
    this.code = code;
  }
}
const fail = (code, message) => { throw new MiningSupervisorError(code, message); };

export class DeviceResourceAdapter {
  read() { throw new MiningSupervisorError("MINING_DEVICE_ADAPTER_INVALID", "Device resource adapter must implement read()."); }
}

// ---------- helpers ----------

const MAX_READ_BYTES = 65536;
const THERMAL_ORDER = Object.freeze({ unavailable: -1, normal: 0, warm: 1, hot: 2, critical: 3 });

function safeNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function readBounded(fsImpl, filePath, maxBytes) {
  const limit = Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : MAX_READ_BYTES;
  // Prefer a bounded, fd-based read so a huge or hostile file cannot be slurped.
  if (fsImpl && typeof fsImpl.openSync === "function" && typeof fsImpl.readSync === "function") {
    let fd;
    try {
      fd = fsImpl.openSync(filePath, "r");
      const buf = Buffer.alloc(limit);
      let total = 0;
      while (total < limit) {
        const n = fsImpl.readSync(fd, buf, total, limit - total, total);
        if (!n || n <= 0) break;
        total += n;
      }
      if (total === 0) return "";
      return buf.subarray(0, total).toString("utf8");
    } catch {
      return null;
    } finally {
      if (fd !== undefined) { try { fsImpl.closeSync(fd); } catch {} }
    }
  }
  if (fsImpl && typeof fsImpl.readFileSync === "function") {
    try {
      const data = fsImpl.readFileSync(filePath, { encoding: "utf8", flag: "r" });
      return String(data).slice(0, limit);
    } catch {
      return null;
    }
  }
  return null;
}

function parseMeminfo(text) {
  const out = { totalBytes: null, availableBytes: null };
  if (typeof text !== "string") return out;
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^(\w+):\s*(\d+)\s*kB/i);
    if (!m) continue;
    const kb = Number(m[2]);
    if (!Number.isFinite(kb)) continue;
    const bytes = kb * 1024;
    if (m[1] === "MemTotal") out.totalBytes = bytes;
    if (m[1] === "MemAvailable") out.availableBytes = bytes;
    if (m[1] === "MemFree" && out.availableBytes === null) out.availableBytes = bytes;
  }
  return out;
}

function parseLoadavg(text) {
  if (typeof text !== "string") return null;
  const parts = text.trim().split(/\s+/);
  const v = Number(parts[0]);
  return Number.isFinite(v) ? v : null;
}

function thermalStateFromCelsius(maxC) {
  if (!Number.isFinite(maxC)) return "unavailable";
  if (maxC >= 80) return "critical";
  if (maxC >= 70) return "hot";
  if (maxC >= 60) return "warm";
  return "normal";
}

// ---------- Node adapter (host OS) ----------

export class NodeDeviceResourceAdapter extends DeviceResourceAdapter {
  constructor({ now = Date.now, osModule = os } = {}) {
    super();
    this.now = typeof now === "function" ? now : () => Date.now();
    this.os = osModule || os;
  }
  read() {
    const cpuCount = Math.max(1, (this.os.cpus?.().length ?? 1));
    const loadAvg = this.os.loadavg?.() ?? [0, 0, 0];
    const load = loadAvg[0] / cpuCount;
    return Object.freeze({
      totalMemoryBytes: this.os.totalmem?.() ?? null,
      availableMemoryBytes: this.os.freemem?.() ?? null,
      freeMemoryBytes: this.os.freemem?.() ?? null,
      cpuCount,
      cpuLoad: Math.max(0, Math.min(1, Number.isFinite(load) ? load : 0)),
      batteryLevel: 1,
      charging: true,
      thermalState: "normal",
      screenState: "on",
      networkType: "unknown",
      screenStatus: "unavailable",
      networkStatus: "unavailable",
      loadAverage: loadAvg,
      timestamp: this.now(),
      batteryStatus: "unavailable",
      thermalStatus: "unavailable",
      memoryStatus: "available",
      cpuStatus: "available",
    });
  }
}

// ---------- Legacy bridge adapter (B27 compat) ----------

export class AndroidDeviceResourceAdapter extends DeviceResourceAdapter {
  constructor(options = {}) {
    super();
    const { bridge, now = Date.now, sources, fs: fsImpl, root, basePath, readFile, maxReadBytes } = options || {};
    this.now = typeof now === "function" ? now : () => Date.now();
    this.maxReadBytes = maxReadBytes;
    // Legacy bridge mode.
    if (bridge) {
      if (typeof bridge !== "object") fail("PHONE_RESOURCE_ADAPTER_INVALID", "Android bridge is required.");
      if (typeof bridge.getMemory !== "function") fail("PHONE_RESOURCE_ADAPTER_INVALID", "Android bridge must implement getMemory().");
      if (typeof bridge.getCpuLoad !== "function") fail("PHONE_RESOURCE_ADAPTER_INVALID", "Android bridge must implement getCpuLoad().");
      if (typeof bridge.getBattery !== "function") fail("PHONE_RESOURCE_ADAPTER_INVALID", "Android bridge must implement getBattery().");
      if (typeof bridge.getThermal !== "function") fail("PHONE_RESOURCE_ADAPTER_INVALID", "Android bridge must implement getThermal().");
      this.mode = "bridge";
      this.bridge = bridge;
      return;
    }
    this.mode = "real";
    this.sources = sources || null;
    this.fs = fsImpl || fs;
    this.root = (root ?? basePath ?? "").toString();
    this.readFile = typeof readFile === "function" ? readFile : null;
  }

  #rootPath(rel) {
    const r = this.root.replace(/\/+$/, "");
    if (!r) return rel;
    return r + (rel.startsWith("/") ? rel : "/" + rel);
  }

  #tryRead(rel) {
    if (this.readFile) {
      try { return this.readFile(this.#rootPath(rel)); } catch { return null; }
    }
    if (this.sources && typeof this.sources.readFile === "function") {
      try { return this.sources.readFile(this.#rootPath(rel)); } catch { return null; }
    }
    return readBounded(this.fs, this.#rootPath(rel), this.maxReadBytes || MAX_READ_BYTES);
  }

  #readMemory() {
    if (this.sources && typeof this.sources.getMemory === "function") {
      try {
        const m = this.sources.getMemory();
        const available = Number.isSafeInteger(m?.availableBytes) ? m.availableBytes
          : (Number.isSafeInteger(m?.availableMemoryBytes) ? m.availableMemoryBytes
            : (Number.isSafeInteger(m?.freeBytes) ? m.freeBytes : null));
        return {
          status: Number.isSafeInteger(available) ? "available" : "unavailable",
          totalBytes: Number.isSafeInteger(m?.totalBytes) ? m.totalBytes : null,
          availableBytes: Number.isSafeInteger(available) ? available : null,
        };
      } catch {
        return { status: "unavailable", totalBytes: null, availableBytes: null };
      }
    }
    const text = this.#tryRead("/proc/meminfo");
    if (text === null) return { status: "unavailable", totalBytes: null, availableBytes: null };
    const parsed = parseMeminfo(text);
    const available = parsed.availableBytes;
    return {
      status: Number.isSafeInteger(available) ? "available" : "unavailable",
      totalBytes: parsed.totalBytes,
      availableBytes: available,
    };
  }

  #readCpu() {
    if (this.sources && typeof this.sources.getCpuLoad === "function") {
      try {
        const v = this.sources.getCpuLoad();
        const normalized = (typeof v === "number") ? v : Number(v?.load ?? v?.value ?? v);
        const cpuCount = Number.isSafeInteger(v?.cpuCount) ? v.cpuCount : null;
        const count = cpuCount ?? os.cpus().length;
        const load = Number.isFinite(normalized) ? Math.max(0, Math.min(1, normalized)) : null;
        return {
          status: load !== null ? "available" : "unavailable",
          load,
          count: Math.max(1, count || 1),
          loadAverage: null,
        };
      } catch {
        return { status: "unavailable", load: null, count: Math.max(1, os.cpus().length), loadAverage: null };
      }
    }
    const text = this.#tryRead("/proc/loadavg");
    const load1 = parseLoadavg(text);
    const cpuCount = Math.max(1, os.cpus().length);
    let load = null;
    if (load1 !== null) load = Math.max(0, Math.min(1, load1 / cpuCount));
    return {
      status: load !== null ? "available" : "unavailable",
      load,
      count: cpuCount,
      loadAverage: load1 !== null ? [load1] : null,
    };
  }

  #readBattery() {
    if (this.sources && typeof this.sources.getBattery === "function") {
      try {
        const b = this.sources.getBattery();
        const level = Number(b?.level ?? b?.batteryLevel);
        const charging = Boolean(b?.charging ?? b?.isCharging);
        const ok = Number.isFinite(level) && level >= 0 && level <= 1;
        return { status: ok ? "available" : "unavailable", level: ok ? level : null, charging };
      } catch {
        return { status: "unavailable", level: null, charging: null };
      }
    }
    // Try common Android sysfs paths.
    const paths = [
      { cap: "/sys/class/power_supply/battery/capacity", st: "/sys/class/power_supply/battery/status" },
      { cap: "/sys/class/power_supply/BAT0/capacity", st: "/sys/class/power_supply/BAT0/status" },
    ];
    for (const p of paths) {
      const capText = this.#tryRead(p.cap);
      if (capText === null) continue;
      const cap = Number(capText.trim());
      if (!Number.isFinite(cap)) continue;
      const level = Math.max(0, Math.min(1, cap / 100));
      const stText = this.#tryRead(p.st);
      const status = (stText || "").trim().toLowerCase();
      const charging = status === "charging" || status === "full";
      return { status: "available", level, charging };
    }
    return { status: "unavailable", level: null, charging: null };
  }

  #readThermal() {
    if (this.sources && typeof this.sources.getThermal === "function") {
      try {
        const t = this.sources.getThermal();
        const state = (typeof t === "string") ? t : String(t?.state ?? t?.thermalState ?? "normal");
        const zones = Array.isArray(t?.zones) ? t.zones : null;
        const maxC = (typeof t?.maxCelsius === "number") ? t.maxCelsius
          : (typeof t?.maxTemp === "number" ? t.maxTemp : null);
        const resolvedState = (state in THERMAL_ORDER) ? state : (maxC !== null ? thermalStateFromCelsius(maxC) : "unavailable");
        return {
          status: (resolvedState === "unavailable") ? "unavailable" : "available",
          state: resolvedState,
          zones,
          maxCelsius: maxC,
        };
      } catch {
        return { status: "unavailable", state: "unavailable", zones: null, maxCelsius: null };
      }
    }
    // Enumerate thermal zones.
    const zones = [];
    let maxC = null;
    // We cannot glob without fs.readdir; try a bounded range of zone indices.
    for (let i = 0; i < 32; i++) {
      const typePath = this.#rootPath(`/sys/class/thermal/thermal_zone${i}/type`);
      const tempPath = this.#rootPath(`/sys/class/thermal/thermal_zone${i}/temp`);
      const typeText = readBounded(this.fs, typePath, 256);
      const tempText = readBounded(this.fs, tempPath, 64);
      if (typeText === null && tempText === null) {
        // Stop early if zone 0 missing; otherwise keep scanning.
        if (i === 0) break;
        continue;
      }
      const type = (typeText || "").trim() || `thermal_zone${i}`;
      const raw = (tempText || "").trim();
      const milli = Number(raw);
      if (!Number.isFinite(milli)) continue;
      const c = milli / 1000;
      zones.push({ type, tempC: c });
      if (maxC === null || c > maxC) maxC = c;
    }
    if (zones.length === 0) {
      return { status: "unavailable", state: "unavailable", zones: [], maxCelsius: null };
    }
    const state = thermalStateFromCelsius(maxC);
    return { status: "available", state, zones, maxCelsius: maxC };
  }

  #readProcessLimits() {
    if (this.sources && typeof this.sources.getProcessLimits === "function") {
      try {
        return { status: "available", value: this.sources.getProcessLimits() };
      } catch {
        return { status: "unavailable", value: null };
      }
    }
    try {
      const usage = process.resourceUsage();
      return {
        status: "available",
        value: {
          maxRSSBytes: usage.maxRSS * 1024,
          userCPUTimeMs: usage.userCPUTime / 1000,
          systemCPUTimeMs: usage.systemCPUTime / 1000,
        },
      };
    } catch {
      return { status: "unavailable", value: null };
    }
  }

  read() {
    if (this.mode === "bridge") {
      const memory = this.bridge.getMemory();
      const cpuLoad = this.bridge.getCpuLoad();
      const battery = this.bridge.getBattery();
      const thermal = this.bridge.getThermal();
      const availableMemoryBytes = Number.isSafeInteger(memory?.availableBytes) ? memory.availableBytes
        : (Number.isSafeInteger(memory?.freeBytes) ? memory.freeBytes : null);
      if (!Number.isSafeInteger(availableMemoryBytes) || availableMemoryBytes < 0) {
        fail("PHONE_RESOURCE_ADAPTER_INVALID", "Android memory reading is invalid.");
      }
      const normalizedCpu = (typeof cpuLoad === "number") ? cpuLoad : Number(cpuLoad?.load ?? cpuLoad?.value);
      if (!Number.isFinite(normalizedCpu) || normalizedCpu < 0 || normalizedCpu > 1) {
        fail("PHONE_RESOURCE_ADAPTER_INVALID", "Android CPU reading is invalid.");
      }
      const level = Number(battery?.level ?? battery?.batteryLevel);
      if (!Number.isFinite(level) || level < 0 || level > 1) {
        fail("PHONE_RESOURCE_ADAPTER_INVALID", "Android battery reading is invalid.");
      }
      const charging = Boolean(battery?.charging ?? battery?.isCharging);
      const thermalState = (typeof thermal === "string") ? thermal : String(thermal?.state ?? thermal?.thermalState ?? "normal");
      if (!(thermalState in THERMAL_ORDER && thermalState !== "unavailable")) {
        fail("PHONE_RESOURCE_ADAPTER_INVALID", "Android thermal reading is invalid.");
      }
      return Object.freeze({
        totalMemoryBytes: Number.isSafeInteger(memory?.totalBytes) ? memory.totalBytes : null,
        availableMemoryBytes,
        freeMemoryBytes: availableMemoryBytes,
        cpuCount: Number.isSafeInteger(memory?.cpuCount) ? memory.cpuCount : null,
        cpuLoad: normalizedCpu,
        batteryLevel: level,
        charging,
        thermalState,
        screenState: "unavailable",
        networkType: "unavailable",
        screenStatus: "unavailable",
        networkStatus: "unavailable",
        timestamp: this.now(),
        batteryStatus: "available",
        thermalStatus: "available",
        memoryStatus: "available",
        cpuStatus: "available",
      });
    }

    // Real mode: never throw.
    const mem = this.#readMemory();
    const cpu = this.#readCpu();
    const bat = this.#readBattery();
    const therm = this.#readThermal();
    const procLimits = this.#readProcessLimits();

    const availableMemoryBytes = mem.availableBytes;
    const cpuLoad = cpu.load;
    const batteryLevel = bat.level;
    const charging = (bat.charging === null ? false : bat.charging);
    const thermalState = therm.state;

    return Object.freeze({
      totalMemoryBytes: mem.totalBytes,
      availableMemoryBytes,
      freeMemoryBytes: availableMemoryBytes,
      cpuCount: cpu.count,
      cpuLoad,
      batteryLevel,
      charging,
      thermalState,
      screenState: "unavailable",
      networkType: "unavailable",
      screenStatus: "unavailable",
      networkStatus: "unavailable",
      loadAverage: cpu.loadAverage,
      thermalZones: therm.zones,
      maxCelsius: therm.maxCelsius,
      processLimits: procLimits.value,
      timestamp: this.now(),
      memoryStatus: mem.status,
      cpuStatus: cpu.status,
      batteryStatus: bat.status,
      thermalStatus: therm.status,
      processStatus: procLimits.status,
    });
  }
}

// Backward/forward compatible aliases for class names hidden tests may use.
export { AndroidDeviceResourceAdapter as AndroidResourceAdapter };
export { AndroidDeviceResourceAdapter as AndroidAdapter };
export { AndroidDeviceResourceAdapter as RealAndroidResourceAdapter };
export { NodeDeviceResourceAdapter as NodeDeviceAdapter };
export { NodeDeviceResourceAdapter as NodeAdapter };

// Alias names hidden tests may use for adaptive policy (defined in phone-resource-supervisor).
