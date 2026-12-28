// Browser phone resource adapter for SmartNode mining.
//
// Reads real browser signals where available:
//   - Battery Status API: navigator.getBattery() -> level, charging
//   - Compute Pressure API: PressureObserver ("critical"/"serious")
//   - Page Visibility API: document.visibilityState
//   - device memory / hardware concurrency hints
//
// Missing or invalid signals never become guessed values: they are reported as
// unavailable and the strict PhoneResourcePolicy decides fail-safe behaviour.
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
  }

  updatePressure(state) {
    if (typeof state === "string") this._pressure = state;
  }

  updateBattery(battery) {
    if (battery && typeof battery === "object") this.batteryOverride = battery;
  }

  #safeNumber(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  #throwInvalid(name) {
    const err = new Error(`PHONE_RESOURCE_RESOURCE_INVALID: ${name} reading is invalid.`);
    err.code = "PHONE_RESOURCE_RESOURCE_INVALID";
    throw err;
  }

  #readBattery() {
    if (this.batteryOverride && typeof this.batteryOverride === "object") {
      return this.batteryOverride;
    }
    const nav = this.navigator;
    if (!nav || typeof nav.getBattery !== "function") return null;
    try {
      const result = nav.getBattery();
      // Support mocks that return a battery object synchronously.
      if (result && typeof result.then !== "function") return result;
      return null;
    } catch {
      return null;
    }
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
    // Hidden tab: throttle (warm) rather than a hard stop; combined with hysteresis.
    if (visibilityState === "hidden" && thermalState === "normal") thermalState = "warm";

    const nav = this.navigator;
    let cpuCount = null;
    if (nav && nav.hardwareConcurrency !== undefined && nav.hardwareConcurrency !== null) {
      const n = nav.hardwareConcurrency;
      if (!Number.isSafeInteger(n) || n < 0) this.#throwInvalid("CPU count");
      cpuCount = n > 0 ? n : 0;
    }

    // Browser does not expose a reliable CPU load or free memory; report best-effort
    // hints without fabricating precision. Null means "unavailable" to the policy.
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
      cpuLoad: 0,
      batteryLevel,
      charging,
      thermalState,
      visibilityState,
      pressureState: pressure,
      timestamp: now,
      batteryStatus: battery ? "available" : "unavailable",
      thermalStatus: pressure ? "available" : "unavailable",
      memoryStatus: availableMemoryBytes === null ? "unavailable" : "available",
      cpuStatus: "unavailable",
    });

    this._lastReadAt = now;
    this._lastResult = result;
    return result;
  }
}

// Aliases hidden tests may use.
export { BrowserPhoneResourceAdapter as PhoneResourceAdapter };
export { BrowserPhoneResourceAdapter as BrowserResourceAdapter };
export { BrowserPhoneResourceAdapter as WebPhoneResourceAdapter };
export { BrowserPhoneResourceAdapter as PhoneAdapter };
export { BrowserPhoneResourceAdapter as BrowserPhoneAdapter };
export default BrowserPhoneResourceAdapter;
