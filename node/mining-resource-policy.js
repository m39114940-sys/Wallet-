// Local, advisory resource gate for opt-in mining workers.
// This policy never grants validator, Witness, peer-trust, or consensus authority.
// All telemetry is untrusted and must be sampled locally; remote peers cannot set it.
const DEVICE_CLASSES = new Set(["phone", "desktop", "server"]);
const THERMAL_STATES = new Set(["cool", "normal", "warm", "hot", "unknown"]);
const MOBILE_PLATFORMS = new Set(["android", "ios"]);
const DESKTOP_PLATFORMS = new Set(["linux", "windows", "macos"]);

function fail(code) {
  const error = new TypeError(code);
  error.code = code;
  throw error;
}

function ownData(object, key) {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) fail("MINING_PROFILE_INVALID");
  return descriptor.value;
}

function validateProfile(profile) {
  if (!profile || typeof profile !== "object" || Array.isArray(profile) ||
      (Object.getPrototypeOf(profile) !== Object.prototype &&
       Object.getPrototypeOf(profile) !== null)) fail("MINING_PROFILE_INVALID");
  const allowed = ["deviceClass", "platform", "totalMemoryMB", "availableMemoryMB",
    "availableStorageMB", "cpuCores", "optIn", "osPermissionGranted",
    "thermalState", "foreground", "battery"];
  const keys = Reflect.ownKeys(profile);
  if (keys.some((key) => typeof key !== "string" || !allowed.includes(key))) fail("MINING_PROFILE_INVALID");
  const value = {};
  for (const key of keys) value[key] = ownData(profile, key);
  const mobile = value.deviceClass === "phone";
  const platforms = mobile ? MOBILE_PLATFORMS : DESKTOP_PLATFORMS;
  if (!DEVICE_CLASSES.has(value.deviceClass) || !platforms.has(value.platform) ||
      !Number.isSafeInteger(value.totalMemoryMB) || value.totalMemoryMB < 256 ||
      !Number.isSafeInteger(value.availableMemoryMB) || value.availableMemoryMB < 0 ||
      value.availableMemoryMB > value.totalMemoryMB ||
      !Number.isSafeInteger(value.availableStorageMB) || value.availableStorageMB < 0 ||
      !Number.isSafeInteger(value.cpuCores) || value.cpuCores < 1 || value.cpuCores > 1024 ||
      typeof value.optIn !== "boolean" || typeof value.osPermissionGranted !== "boolean" ||
      !THERMAL_STATES.has(value.thermalState) || typeof value.foreground !== "boolean") {
    fail("MINING_PROFILE_INVALID");
  }
  if (mobile) {
    if (!value.battery || typeof value.battery !== "object" || Array.isArray(value.battery) ||
        Object.getPrototypeOf(value.battery) !== Object.prototype ||
        Reflect.ownKeys(value.battery).length !== 2 ||
        !Reflect.ownKeys(value.battery).every((key) => key === "charging" || key === "level") ||
        typeof ownData(value.battery, "charging") !== "boolean" ||
        typeof ownData(value.battery, "level") !== "number" ||
        !Number.isFinite(value.battery.level) || value.battery.level < 0 || value.battery.level > 1) {
      fail("MINING_PROFILE_INVALID");
    }
    value.battery = { level: ownData(value.battery, "level"), charging: ownData(value.battery, "charging") };
  } else if (value.battery !== undefined && value.battery !== null) {
    fail("MINING_PROFILE_INVALID");
  }
  return value;
}

function denied(reason) {
  return Object.freeze({
    allowed: false, mode: "observer", reason, maxCpuDutyPercent: 0,
    mayBecomeValidator: false, mayBecomeWitness: false, telemetryIsAuthority: false,
  });
}

/** Local-only eligibility. Re-evaluate continuously and stop on any failed condition. */
export function evaluateMiningEligibility(input) {
  const p = validateProfile(input);
  if (!p.optIn) return denied("USER_OPT_IN_REQUIRED");
  if (!p.osPermissionGranted) return denied("OS_PERMISSION_REQUIRED");
  if (p.thermalState === "warm" || p.thermalState === "hot") return denied("THERMAL_LIMIT");
  if (p.thermalState === "unknown") return denied("THERMAL_STATE_UNKNOWN");

  if (p.deviceClass === "phone") {
    if (p.totalMemoryMB < 4096) return denied("PHONE_MEMORY_BELOW_MINIMUM");
    if (p.availableMemoryMB < 1024) return denied("AVAILABLE_MEMORY_LOW");
    if (p.availableStorageMB < 512) return denied("AVAILABLE_STORAGE_LOW");
    if (p.cpuCores < 4) return denied("CPU_CAPABILITY_LOW");
    if (!p.foreground) return denied("PHONE_MUST_REMAIN_FOREGROUND");
    if (!p.battery.charging && p.battery.level < 0.6) return denied("BATTERY_BELOW_MINIMUM");
    return Object.freeze({
      allowed: true, mode: "low-duty-worker", reason: "ELIGIBLE", maxCpuDutyPercent: 10,
      mayBecomeValidator: false, mayBecomeWitness: false, telemetryIsAuthority: false,
    });
  }

  if (p.totalMemoryMB < 8192) return denied("DESKTOP_MEMORY_BELOW_MINIMUM");
  if (p.availableMemoryMB < 2048) return denied("AVAILABLE_MEMORY_LOW");
  if (p.availableStorageMB < 1024) return denied("AVAILABLE_STORAGE_LOW");
  if (p.cpuCores < 4) return denied("CPU_CAPABILITY_LOW");
  return Object.freeze({
    allowed: true, mode: p.deviceClass === "server" ? "server-worker" : "desktop-worker",
    reason: "ELIGIBLE", maxCpuDutyPercent: p.deviceClass === "server" ? 50 : 35,
    mayBecomeValidator: false, mayBecomeWitness: false, telemetryIsAuthority: false,
  });
}
