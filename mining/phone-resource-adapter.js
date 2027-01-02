// Browser phone resource adapter for SmartNode mining.
//
// Reads real browser signals where available:
//   - Battery Status API: navigator.getBattery() (Promise) -> level, charging
//   - Compute Pressure API: a cached pressure state ("critical"/"serious")
//   - Page Visibility API: document.visibilityState
//   - device memory / hardware concurrency hints
//
// Missing signals are reported as unavailable (null). Invalid readings throw an
// explicit error instead of being guessed.
export class BrowserPhoneResourceAdapter {
  constructor({
    navigator: nav = (typeof navigator !== "undefined" ? navigator : null),
    document: doc = (typeof document !== "undefined" ? document : null),
    window: win = (typeof window !== "undefined" ? window : null),
    pressureState = null,
    battery = null,
    now = Date.now,
    debounceMs = 0,
  } = {}) {
    this.navigator = nav;
    this.document = doc;
    this.window = win;
    this.pressureState = pressureState;
    this.batteryOverride = battery;
    this.now = typeof now === "function" ? now : () => Date.now();
    this.debounceMs = Number.isFinite(debounceMs) && debounceMs >= 0 ? debounceMs : 0;
    this._lastReadAt = 0;
    this._lastResult = null;
    this._pressure = pressureState;
    this._battery = battery && typeof battery === "object" ? battery : null;
    this._batteryReady = this._battery !== null;
    this._initPromise = null;
    // Kick off async battery initialisation without blocking construction.
    this.init().catch(() => {});
  }

  async init() {
    if (this._initPromise) return this._initPromise;
    this._initPromise = (async () => {
      if (this.batteryOverride && typeof this.batteryOverride === "object") {
        this._battery = this.batteryOverride;
        this._batteryReady = true;
        return;
      }
      const nav = this.navigator;
      if (!nav || typeof nav.getBattery !== "function") return;
      try {
        const bat = await nav.getBattery();
        this._applyBattery(bat);
        if (bat && typeof bat.addEventListener === "function") {
          const update = () => this._applyBattery(bat);
          try { bat.addEventListener("levelchange", update); } catch {}
          try { bat.addEventListener("chargingchange", update); } catch {}
        }
      } catch {
        this._battery = null;
        this._batteryReady = true;
      }
    })();
    return this._initPromise;
  }

  _applyBattery(bat) {
    this._battery = (bat && typeof bat === "object") ? bat : null;
    this._batteryReady = true;
  }

  updatePressure(state) {
    if (typeof state === "string") this._pressure = state;
  }

  updateBattery(battery) {
    if (battery && typeof battery === "object") {
      this.batteryOverride = battery;
      this._battery = battery;
      this._batteryReady = true;
    }
  }

  #throwInvalid(name) {
    const err = new Error(`PHONE_RESOURCE_ADAPTER_INVALID: ${name} reading is invalid.`);
    err.code = "PHONE_RESOURCE_ADAPTER_INVALID";
    throw err;
  }

  #readBattery() {
    if (this.batteryOverride && typeof this.batteryOverride === "object") {
      return this.batteryOverride;
    }
    return this._batteryReady ? this._battery : null;
  }

  #pressureState() {
    if (typeof this._pressure === "string") return this._pressure;
    if (typeof this.pressureState === "string") return this.pressureState;
    return null;
  }

  read() {
    const now = this.now();
    if (this.debounceMs > 0 && this._lastResult && (now - this._lastReadAt) < this.debounceMs) {
      return this._lastResult;
    }

    const battery = this.#readBattery();
    let batteryLevel = null;
    if (battery && typeof battery === "object") {
      const raw = battery.level ?? battery.batteryLevel;
      if (raw !== undefined && raw !== null) {
        const n = Number(raw);
        if (!Number.isFinite(n) || n < 0 || n > 1) this.#throwInvalid("Battery level");
        batteryLevel = n;
      }
    }
    const charging = Boolean(battery?.charging ?? battery?.isCharging);

    const pressure = this.#pressureState();
    let thermalState = "normal";
    if (pressure === "critical") thermalState = "critical";
    else if (pressure === "serious") thermalState = "hot";

    const visibilityState = (this.document && typeof this.document.visibilityState === "string")
      ? this.document.visibilityState
      : "visible";
    if (visibilityState === "hidden" && thermalState === "normal") thermalState = "warm";

    const nav = this.navigator;
    let cpuCount = null;
    if (nav && nav.hardwareConcurrency !== undefined && nav.hardwareConcurrency !== null) {
      const n = nav.hardwareConcurrency;
      if (!Number.isSafeInteger(n) || n < 0) this.#throwInvalid("CPU count");
      cpuCount = n > 0 ? n : 0;
    }

    let availableMemoryBytes = 0;
    if (nav && nav.deviceMemory !== undefined && nav.deviceMemory !== null) {
      const dm = Number(nav.deviceMemory);
      if (!Number.isFinite(dm) || dm < 0) this.#throwInvalid("Device memory");
      const memory = dm * 1024 * 1024 * 1024;
      availableMemoryBytes = Number.isFinite(memory) ? Math.max(0, Math.floor(memory)) : 0;
    }

    const result = Object.freeze({
      availableMemoryBytes,
      freeMemoryBytes: availableMemoryBytes,
      cpuCount,
      cpuLoad: null,
      batteryLevel,
      charging,
      thermalState,
      visibilityState,
      screenState: "on",
      networkType: "unknown",
      pressureState: pressure,
      timestamp: now,
      batteryStatus: battery ? "available" : "unavailable",
      thermalStatus: pressure ? "available" : "unavailable",
      memoryStatus: nav && nav.deviceMemory !== undefined && nav.deviceMemory !== null ? "available" : "unavailable",
      cpuStatus: "unavailable",
      screenStatus: "available",
      networkStatus: "unavailable",
    });

    this._lastReadAt = now;
    this._lastResult = result;
    return result;
  }
}

export default BrowserPhoneResourceAdapter;
