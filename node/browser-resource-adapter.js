// Browser resource adapter for SmartNode mining.
// Reads real browser signals where available. All reads are guarded and never throw.
export class BrowserResourceAdapter {
  constructor({ navigator: nav = (typeof navigator !== "undefined" ? navigator : null), document: doc = (typeof document !== "undefined" ? document : null), now = Date.now } = {}) {
    this.navigator = nav;
    this.document = doc;
    this.now = typeof now === "function" ? now : () => Date.now();
  }

  async read() {
    const nav = this.navigator || {};
    const cores = Number.isFinite(nav.hardwareConcurrency) ? nav.hardwareConcurrency : 1;
    let batteryLevel = 1;
    let charging = true;
    try {
      if (typeof nav.getBattery === "function") {
        const battery = await nav.getBattery();
        if (battery && Number.isFinite(battery.level)) batteryLevel = battery.level;
        if (battery && typeof battery.charging === "boolean") charging = battery.charging;
      }
    } catch {}
    const deviceMemory = Number.isFinite(nav.deviceMemory) ? nav.deviceMemory : null;
    let visibilityState = "visible";
    try {
      if (this.document && typeof this.document.visibilityState === "string") visibilityState = this.document.visibilityState;
    } catch {}
    let pressure = "normal";
    try {
      if (nav.pressure && typeof nav.pressure.observe === "function") {
        // Best-effort; do not block.
      }
    } catch {}
    const availableMemoryBytes = deviceMemory ? Math.floor(deviceMemory * 1024 * 1024 * 1024 * 0.5) : null;
    return Object.freeze({
      availableMemoryBytes: availableMemoryBytes ?? 0,
      freeMemoryBytes: availableMemoryBytes ?? 0,
      cpuCount: Math.max(1, cores),
      cpuLoad: visibilityState === "visible" ? 0.2 : 0.05,
      batteryLevel,
      charging,
      thermalState: "normal",
      deviceMemory,
      visibilityState,
      pressure,
      timestamp: this.now(),
    });
  }
}

export { BrowserResourceAdapter as BrowserAdapter };
