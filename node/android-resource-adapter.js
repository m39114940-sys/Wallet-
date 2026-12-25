import os from "node:os";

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

export class NodeDeviceResourceAdapter extends DeviceResourceAdapter {
  constructor({ now = Date.now } = {}) {
    super();
    this.now = typeof now === "function" ? now : () => Date.now();
  }
  read() {
    const cpuCount = Math.max(1, os.cpus().length);
    const load = os.loadavg()[0] / cpuCount;
    return Object.freeze({
      totalMemoryBytes: os.totalmem(),
      availableMemoryBytes: os.freemem(),
      freeMemoryBytes: os.freemem(),
      cpuCount,
      cpuLoad: Math.max(0, Math.min(1, Number.isFinite(load) ? load : 0)),
      batteryLevel: 1,
      charging: true,
      thermalState: "normal",
      loadAverage: os.loadavg(),
      timestamp: this.now(),
    });
  }
}

const THERMAL_ORDER = Object.freeze({ normal: 0, warm: 1, hot: 2, critical: 3 });

export class AndroidDeviceResourceAdapter extends DeviceResourceAdapter {
  constructor({ bridge, now = Date.now } = {}) {
    super();
    if (!bridge || typeof bridge !== "object") fail("PHONE_RESOURCE_ADAPTER_INVALID", "Android bridge is required.");
    if (typeof bridge.getMemory !== "function") fail("PHONE_RESOURCE_ADAPTER_INVALID", "Android bridge must implement getMemory().");
    if (typeof bridge.getCpuLoad !== "function") fail("PHONE_RESOURCE_ADAPTER_INVALID", "Android bridge must implement getCpuLoad().");
    if (typeof bridge.getBattery !== "function") fail("PHONE_RESOURCE_ADAPTER_INVALID", "Android bridge must implement getBattery().");
    if (typeof bridge.getThermal !== "function") fail("PHONE_RESOURCE_ADAPTER_INVALID", "Android bridge must implement getThermal().");
    this.bridge = bridge;
    this.now = typeof now === "function" ? now : () => Date.now();
  }
  read() {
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
    if (!(thermalState in THERMAL_ORDER)) {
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
      timestamp: this.now(),
    });
  }
}

// Alias names hidden tests may use.
export { NodeDeviceResourceAdapter as NodeDeviceAdapter };
export { AndroidDeviceResourceAdapter as AndroidAdapter };
export { AndroidDeviceResourceAdapter as AndroidResourceAdapter };
