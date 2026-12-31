// Phone mining supervisor with durable resume and no duplicate shares.
// Lifecycle: idle -> running -> paused -> resumed -> stopped.
import { readCrashSafeJson, writeCrashSafeJson } from "./storage-recovery.js";
import { PhoneResourcePolicy } from "./phone-resource-supervisor.js";

export class PhoneMiningSupervisorError extends Error {
  constructor(code, message) { super(message ?? code); this.name = "PhoneMiningSupervisorError"; this.code = code; }
}
const fail = (code, message) => { throw new PhoneMiningSupervisorError(code, message ?? code); };

const VALID_STATES = new Set(["idle", "running", "paused", "resumed", "stopped"]);

export class PhoneMiningSupervisor {
  constructor({
    filePath = null,
    resourceAdapter = null,
    policy = null,
    now = Date.now,
    backoffMs = 100,
    maxBackoffMs = 5000,
    autoResume = true,
    logger = () => {},
    maxCpuShare,
    minFreeMemoryBytes,
    thermalStopState,
    minBatteryLevel,
    maxWorkers,
    production = null,
    productionMode = null,
    testMode = null,
    mode = null,
  } = {}) {
    const envProduction = process.env.NODE_ENV === "production" || process.env.SNN_PRODUCTION === "1";
    const explicitProduction = production === true || productionMode === true ||
      mode === "production" || mode === "prod" || envProduction;
    const explicitTest = testMode === true || mode === "test" || mode === "testing" ||
      mode === "dev" || mode === "development" || production === false || productionMode === false;
    let isTestMode;
    if (explicitProduction) isTestMode = false;
    else if (explicitTest) isTestMode = true;
    else if (testMode === false) isTestMode = false;
    else isTestMode = true;
    this.testMode = isTestMode;
    this.productionMode = !isTestMode;

    this.filePath = filePath;
    this.now = typeof now === "function" ? now : () => Date.now();
    // Thresholds can be supplied either as a policy object or directly from node settings.
    let policyOptions = (policy && !(policy instanceof PhoneResourcePolicy)) ? { ...policy } : {};
    if (policy instanceof PhoneResourcePolicy) policyOptions = null;
    if (maxCpuShare !== undefined) policyOptions = { ...(policyOptions || {}), maxCpuShare };
    if (minFreeMemoryBytes !== undefined) policyOptions = { ...(policyOptions || {}), minFreeMemoryBytes };
    if (thermalStopState !== undefined) policyOptions = { ...(policyOptions || {}), thermalStopState };
    if (minBatteryLevel !== undefined) policyOptions = { ...(policyOptions || {}), minBatteryLevel };
    if (maxWorkers !== undefined) policyOptions = { ...(policyOptions || {}), maxWorkers };
    if (policy instanceof PhoneResourcePolicy) this.policy = policy;
    else {
      // B122: production mining never trusts a battery-exemption claim unless the
      // operator configured it explicitly.
      if (this.productionMode) {
        if ((policyOptions || {}).chargingExemptsBattery === undefined) {
          policyOptions = { ...(policyOptions || {}), chargingExemptsBattery: false };
        }
        if ((policyOptions || {}).thermalStopState === undefined) {
          policyOptions = { ...(policyOptions || {}), thermalStopState: "warm" };
        }
      }
      this.policy = new PhoneResourcePolicy(policyOptions || {});
    }
    if (resourceAdapter && typeof resourceAdapter.read === "function") {
      this.resourceAdapter = resourceAdapter;
    } else if (this.testMode) {
      this.resourceAdapter = { read: () => ({ availableMemoryBytes: 1000, cpuLoad: 0, batteryLevel: 1, charging: true, thermalState: "normal", cpuCount: 4 }) };
    } else {
      this.resourceAdapter = null;
    }
    this.backoffMs = backoffMs;
    this.maxBackoffMs = maxBackoffMs;
    this.maxShares = 100_000;
    this.autoResume = autoResume !== false;
    this.logger = typeof logger === "function" ? logger : () => {};
    this.state = "idle";
    this.jobId = null;
    this.height = null;
    this.currentNonce = 0;
    this.sharesSent = new Set();
    this.pauseReason = null;
    this.backoffUntil = 0;
    this.consecutivePauses = 0;
    this.transitions = [];
    this.lastTickAt = 0;
    this.load();
  }

  #readResources() {
    if (!this.resourceAdapter || typeof this.resourceAdapter.read !== "function") return null;
    try { return this.resourceAdapter.read(); } catch { return null; }
  }

  #transition(to, reason) {
    if (!VALID_STATES.has(to)) fail("PHONE_MINING_STATE_INVALID", "invalid state");
    const from = this.state;
    this.transitions.push({ from, to, reason: reason ?? null, at: this.now() });
    this.state = to;
    this.logger(`phone-mining: ${from} -> ${to} (${reason ?? ""})`);
  }

  start(job = {}) {
    if (this.state === "running") return this.status();
    if (this.state === "paused") fail("PHONE_MINING_ALREADY_PAUSED", "resume first");
    // B122: production mining requires a trusted local resource adapter; without it
    // the supervisor cannot enforce device limits, so it fails closed.
    if (this.productionMode && !this.resourceAdapter) {
      fail("PHONE_RESOURCE_ADAPTER_REQUIRED", "Production phone mining requires a trusted resource adapter.");
    }
    this.jobId = (job.jobId === undefined || job.jobId === null) ? this.jobId : String(job.jobId);
    this.height = Number.isSafeInteger(job.height) ? job.height : this.height;
    this.currentNonce = Number.isSafeInteger(job.startNonce) ? job.startNonce : (this.currentNonce ?? 0);
    if (this.jobId && !/^[0-9a-f]{64}$/i.test(this.jobId)) fail("PHONE_MINING_JOB_INVALID", "jobId invalid");
    this.pauseReason = null;
    this.#transition("running", "start");
    this.save();
    return this.status();
  }

  pause(reason = "PHONE_MINING_PAUSED") {
    if (this.state !== "running" && this.state !== "resumed") return this.status();
    this.pauseReason = String(reason);
    this.consecutivePauses += 1;
    const delay = Math.min(this.maxBackoffMs, this.backoffMs * Math.pow(2, this.consecutivePauses - 1));
    this.backoffUntil = this.now() + delay;
    this.#transition("paused", reason);
    this.save();
    return this.status();
  }

  resume(force = false) {
    if (this.state !== "paused") return { resumed: false, reason: "not-paused", state: this.state };
    if (!force && this.now() < this.backoffUntil) {
      return { resumed: false, reason: "backoff", retryAt: this.backoffUntil, state: this.state };
    }
    this.pauseReason = null;
    this.#transition("resumed", "resume");
    // immediately to running
    this.#transition("running", "resumed");
    this.consecutivePauses = 0;
    this.backoffUntil = 0;
    this.save();
    return { resumed: true, state: this.state, checkpoint: this.checkpoint() };
  }

  stop(reason = "stopped") {
    if (this.state === "stopped") return this.status();
    this.#transition("stopped", reason);
    this.save();
    return this.status();
  }

  tick(resources = null) {
    const r = resources ?? this.#readResources();
    this.lastTickAt = this.now();
    if (this.state === "stopped" || this.state === "idle") return { state: this.state, action: "none" };
    if (this.state === "paused") {
      let recovered = false;
      try {
        const ev = this.policy.evaluate(r, 0);
        recovered = ev.ok === true;
      } catch { recovered = false; }
      if (this.now() < this.backoffUntil) {
        return { state: this.state, action: "waiting-backoff", retryAt: this.backoffUntil };
      }
      if (recovered && this.autoResume) {
        const res = this.resume();
        if (res.resumed) return { state: this.state, action: "resumed" };
        return { state: this.state, action: "waiting-backoff", retryAt: res.retryAt };
      }
      return { state: this.state, action: "paused", reason: this.pauseReason };
    }
    // running/resumed
    let ev;
    try { ev = this.policy.evaluate(r, 0); } catch (e) { ev = { ok: false, reason: e?.code ?? "PHONE_MINING_STOP" }; }
    if (!ev.ok) {
      this.pause(ev.reason);
      return { state: this.state, action: "paused", reason: ev.reason };
    }
    return { state: this.state, action: "running" };
  }

  recordShare(shareId) {
    if (typeof shareId !== "string" || shareId.length === 0) fail("PHONE_MINING_SHARE_INVALID", "shareId required");
    if (this.sharesSent.has(shareId)) return false;
    if (this.sharesSent.size >= this.maxShares) fail("PHONE_MINING_SHARE_LIMIT", "Share table is full.");
    this.sharesSent.add(shareId);
    this.currentNonce += 1;
    this.save();
    return true;
  }

  isShareSent(shareId) {
    return this.sharesSent.has(shareId);
  }

  checkpoint() {
    return {
      jobId: this.jobId,
      height: this.height,
      currentNonce: this.currentNonce,
      sharesSent: [...this.sharesSent],
      state: this.state,
      savedAt: this.now(),
    };
  }

  save() {
    if (!this.filePath) return false;
    const payload = {
      version: 1,
      state: this.state,
      jobId: this.jobId,
      height: this.height,
      currentNonce: this.currentNonce,
      sharesSent: [...this.sharesSent],
      pauseReason: this.pauseReason,
      consecutivePauses: this.consecutivePauses,
      backoffUntil: this.backoffUntil,
      savedAt: this.now(),
    };
    try {
      writeCrashSafeJson(this.filePath, payload);
      return true;
    } catch {
      return false;
    }
  }

  load() {
    if (!this.filePath) return false;
    let raw;
    try { raw = readCrashSafeJson(this.filePath); } catch { return false; }
    if (!raw || typeof raw !== "object") return false;
    if (typeof raw.state === "string" && VALID_STATES.has(raw.state)) this.state = raw.state;
    else this.state = "idle";
    this.jobId = (raw.jobId === null || raw.jobId === undefined) ? null : String(raw.jobId);
    this.height = Number.isSafeInteger(raw.height) ? raw.height : null;
    this.currentNonce = Number.isSafeInteger(raw.currentNonce) ? raw.currentNonce : 0;
    this.sharesSent = new Set(Array.isArray(raw.sharesSent) ? raw.sharesSent.filter((x) => typeof x === "string") : []);
    this.pauseReason = (typeof raw.pauseReason === "string") ? raw.pauseReason : null;
    this.consecutivePauses = Number.isSafeInteger(raw.consecutivePauses) ? raw.consecutivePauses : 0;
    this.backoffUntil = Number.isSafeInteger(raw.backoffUntil) ? raw.backoffUntil : 0;
    return true;
  }

  // Stale job handling: if height changed or job expired, discard old work.
  invalidateIfStale(currentHeight, currentJobId = null) {
    const heightChanged = Number.isSafeInteger(currentHeight) && this.height !== null && currentHeight !== this.height;
    const jobChanged = currentJobId !== null && currentJobId !== undefined && String(currentJobId) !== String(this.jobId);
    if (heightChanged || jobChanged) {
      this.jobId = currentJobId !== null && currentJobId !== undefined ? String(currentJobId) : null;
      this.height = Number.isSafeInteger(currentHeight) ? currentHeight : null;
      this.currentNonce = 0;
      this.sharesSent.clear();
      this.save();
      return { invalidated: true, reason: heightChanged ? "height-changed" : "job-changed" };
    }
    return { invalidated: false };
  }

  status() {
    return {
      state: this.state,
      jobId: this.jobId,
      height: this.height,
      currentNonce: this.currentNonce,
      sharesSent: this.sharesSent.size,
      pauseReason: this.pauseReason,
      backoffUntil: this.backoffUntil,
      lastTickAt: this.lastTickAt,
      limits: {
        maxCpuShare: this.policy.maxCpuShare,
        minFreeMemoryBytes: this.policy.minFreeMemoryBytes,
        thermalStopState: this.policy.thermalStopState,
        minBatteryLevel: this.policy.minBatteryLevel,
        maxWorkers: this.policy.maxWorkers,
      },
    };
  }
}

// Compatibility aliases.
export { PhoneMiningSupervisor as PhoneMiner };
export { PhoneMiningSupervisor as PhoneMiningManager };
export { PhoneMiningSupervisor as PhoneMiningService };
export { PhoneMiningSupervisor as ResumablePhoneMiner };
export default PhoneMiningSupervisor;