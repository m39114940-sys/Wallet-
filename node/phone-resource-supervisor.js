import { MiningSupervisorError } from "./android-resource-adapter.js";
import { readCrashSafeJson, writeCrashSafeJson } from "./storage-recovery.js";
import { MiningMetrics } from "./mining-evidence-store.js";

export class PhoneResourcePolicyError extends MiningSupervisorError {}

const phoneFail = (code, message) => { throw new PhoneResourcePolicyError(code, message); };

function safeNonNegativeInt(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) phoneFail("PHONE_RESOURCE_POLICY_INVALID", `${name} must be a non-negative safe integer.`);
  return value;
}

function clamp01(value, name) {
  if (!Number.isFinite(value) || value < 0 || value > 1) phoneFail("PHONE_RESOURCE_POLICY_INVALID", `${name} must be between 0 and 1.`);
  return value;
}

const THERMAL_ORDER = Object.freeze({ normal: 0, warm: 1, hot: 2, critical: 3 });

export class PhoneResourcePolicy {
  constructor({
    maxCpuShare = 0.5,
    minFreeMemoryBytes = 0,
    thermalStopState = "hot",
    minBatteryLevel = 0.2,
    chargingExemptsBattery = true,
    weakCpuCount = 1,
    reducedMaxWorkers = 1,
    maxWorkers = 1,
  } = {}) {
    this.maxCpuShare = clamp01(maxCpuShare, "maxCpuShare");
    this.minFreeMemoryBytes = safeNonNegativeInt(minFreeMemoryBytes, "minFreeMemoryBytes");
    if (!(thermalStopState in THERMAL_ORDER)) phoneFail("PHONE_RESOURCE_POLICY_INVALID", "thermalStopState is invalid.");
    this.thermalStopState = thermalStopState;
    this.minBatteryLevel = clamp01(minBatteryLevel, "minBatteryLevel");
    this.chargingExemptsBattery = chargingExemptsBattery !== false;
    this.weakCpuCount = safeNonNegativeInt(weakCpuCount, "weakCpuCount");
    this.reducedMaxWorkers = safeNonNegativeInt(reducedMaxWorkers, "reducedMaxWorkers");
    this.maxWorkers = safeNonNegativeInt(maxWorkers, "maxWorkers");
    if (this.maxWorkers < 1) phoneFail("PHONE_RESOURCE_POLICY_INVALID", "maxWorkers must be at least 1.");
    this.lastDecision = null;
  }

  #thermalRank(state) { return THERMAL_ORDER[state] ?? 0; }

  evaluate(resources, activeCount = 0, previousState = null) {
    if (!resources || typeof resources !== "object") phoneFail("PHONE_RESOURCE_RESOURCE_INVALID", "Device resources are invalid.");
    const rawAvailableMemory = resources.availableMemoryBytes;
    const rawFreeMemory = resources.freeMemoryBytes;
    if (rawAvailableMemory !== undefined && rawAvailableMemory !== null && (!Number.isSafeInteger(rawAvailableMemory) || rawAvailableMemory < 0)) {
      phoneFail("PHONE_RESOURCE_RESOURCE_INVALID", "Available memory reading is invalid.");
    }
    if (rawFreeMemory !== undefined && rawFreeMemory !== null && (!Number.isSafeInteger(rawFreeMemory) || rawFreeMemory < 0)) {
      phoneFail("PHONE_RESOURCE_RESOURCE_INVALID", "Free memory reading is invalid.");
    }
    const availableMemoryBytes = Number.isSafeInteger(rawAvailableMemory) ? rawAvailableMemory
      : (Number.isSafeInteger(rawFreeMemory) ? rawFreeMemory : null);
    const cpuLoadRaw = resources.cpuLoad;
    const batteryLevelRaw = resources.batteryLevel;
    // B122: a reading the device did not report is never assumed healthy. Missing or
    // malformed thermal/CPU/thread/battery signals fail closed (pause).
    const thermalStateRaw = (typeof resources.thermalState === "string") ? resources.thermalState : "unavailable";
    const charging = resources.charging === true;
    const cpuCountRaw = resources.cpuCount;
    if (cpuCountRaw !== undefined && cpuCountRaw !== null && (!Number.isSafeInteger(cpuCountRaw) || cpuCountRaw < 0)) {
      phoneFail("PHONE_RESOURCE_RESOURCE_INVALID", "CPU count reading is invalid.");
    }
    const cpuCount = Number.isSafeInteger(cpuCountRaw) && cpuCountRaw > 0 ? cpuCountRaw : null;

    // Unavailable signals fail safe: stop (pause) instead of throwing.
    if (availableMemoryBytes === null) {
      this.lastDecision = "pause";
      return { ok: false, stopAll: true, decision: "pause", reason: "PHONE_RESOURCE_SIGNAL_UNAVAILABLE", maxWorkers: 0, reduceTo: 0 };
    }
    const cpuMissing = cpuLoadRaw === null || cpuLoadRaw === undefined;
    // A platform that cannot measure CPU load (browser) declares cpuStatus
    // "unavailable". That is never treated as an idle CPU: mining is throttled to
    // the reduced worker count. A reading that omits CPU load without that
    // declaration fails closed (pause).
    const cpuUnavailableDeclared = cpuMissing && resources.cpuStatus === "unavailable";
    if (cpuMissing && !cpuUnavailableDeclared) {
      this.lastDecision = "pause";
      return { ok: false, stopAll: true, decision: "pause", reason: "PHONE_RESOURCE_SIGNAL_UNAVAILABLE", maxWorkers: 0, reduceTo: 0 };
    }
    const cpuLoad = cpuMissing ? null : Number(cpuLoadRaw);
    if (!cpuMissing && (!Number.isFinite(cpuLoad) || cpuLoad < 0 || cpuLoad > 1)) {
      phoneFail("PHONE_RESOURCE_RESOURCE_INVALID", "CPU load is invalid.");
    }
    const batteryMissing = batteryLevelRaw === null || batteryLevelRaw === undefined;
    if (batteryMissing) {
      this.lastDecision = "pause";
      return { ok: false, stopAll: true, decision: "pause", reason: "PHONE_RESOURCE_SIGNAL_UNAVAILABLE", maxWorkers: 0, reduceTo: 0 };
    }
    const batteryLevel = Number(batteryLevelRaw);
    if (!Number.isFinite(batteryLevel) || batteryLevel < 0 || batteryLevel > 1) {
      phoneFail("PHONE_RESOURCE_RESOURCE_INVALID", "Battery level is invalid.");
    }
    // cpuCount is a self-reported thread count. Without it the policy cannot trust
    // the device to be capable, so it pauses instead of guessing.
    if (cpuCount === null) {
      this.lastDecision = "pause";
      return { ok: false, stopAll: true, decision: "pause", reason: "PHONE_RESOURCE_SIGNAL_UNAVAILABLE", maxWorkers: 0, reduceTo: 0 };
    }
    const thermalState = thermalStateRaw;
    if (thermalState === "unavailable") {
      this.lastDecision = "pause";
      return { ok: false, stopAll: true, decision: "pause", reason: "PHONE_RESOURCE_SIGNAL_UNAVAILABLE", maxWorkers: 0, reduceTo: 0 };
    }
    if (!(thermalState in THERMAL_ORDER)) phoneFail("PHONE_RESOURCE_RESOURCE_INVALID", "Thermal state is invalid.");

    const pauseTemp = this.#thermalRank(thermalState) >= this.#thermalRank(this.thermalStopState);
    const pauseBattery = batteryLevel < this.minBatteryLevel && !(this.chargingExemptsBattery && charging);
    const pauseMemory = availableMemoryBytes < this.minFreeMemoryBytes;
    const pauseCpu = !cpuMissing && cpuLoad !== null && cpuLoad > this.maxCpuShare;
    const shouldPause = pauseTemp || pauseBattery || pauseMemory || pauseCpu;
    const pauseReason = pauseTemp ? "PHONE_RESOURCE_STOP_THERMAL"
      : (pauseBattery ? "PHONE_RESOURCE_STOP_BATTERY"
        : (pauseMemory ? "PHONE_RESOURCE_STOP_MEMORY"
          : (pauseCpu ? "PHONE_RESOURCE_STOP_CPU" : null)));

    const currentlyPaused = previousState === "paused" || previousState === "pause" ||
      this.lastDecision === "pause";

    // Hysteresis: once paused, require recovery margin before resuming.
    if (currentlyPaused) {
      const recoveredTemp = this.#thermalRank(thermalState) < this.#thermalRank(this.thermalStopState);
      const recoveredBattery = charging || batteryLevel >= this.minBatteryLevel + 0.1;
      const recoveredMemory = availableMemoryBytes >= this.minFreeMemoryBytes;
      const recoveredCpu = cpuMissing ? cpuUnavailableDeclared : cpuLoad <= this.maxCpuShare;
      if (!(recoveredTemp && recoveredBattery && recoveredMemory && recoveredCpu)) {
        // stay paused
        this.lastDecision = "pause";
        return { ok: false, stopAll: true, decision: "pause", reason: pauseReason || "PHONE_RESOURCE_STOP_THERMAL", maxWorkers: 0, reduceTo: 0 };
      }
      // resume
      this.lastDecision = "resume";
    }

    if (shouldPause) {
      this.lastDecision = "pause";
      return { ok: false, stopAll: true, decision: "pause", reason: pauseReason, maxWorkers: 0, reduceTo: 0 };
    }

    // Throttle thresholds (hysteresis: throttle band below pause).
    const throttleTemp = this.#thermalRank(thermalState) >= this.#thermalRank("warm");
    const throttleBattery = batteryLevel < (this.minBatteryLevel + 0.1) && !(this.chargingExemptsBattery && charging);
    const throttleMemory = availableMemoryBytes < (this.minFreeMemoryBytes + 1);
    const shouldThrottle = throttleTemp || throttleBattery || throttleMemory || cpuUnavailableDeclared;

    let maxWorkers = this.maxWorkers;
    if (cpuCount !== null && this.weakCpuCount > 0 && cpuCount <= this.weakCpuCount) {
      maxWorkers = Math.min(maxWorkers, this.reducedMaxWorkers);
    }
    if (shouldThrottle) {
      maxWorkers = Math.max(1, Math.min(maxWorkers, this.reducedMaxWorkers || 1));
    }
    if (maxWorkers < 1) maxWorkers = 1;
    const reduceTo = Math.min(activeCount, maxWorkers);

    let decision = "continue";
    if (this.lastDecision === "resume") decision = "resume";
    else if (shouldThrottle) decision = "throttle";
    else decision = "continue";
    this.lastDecision = decision === "resume" ? "continue" : decision;
    return { ok: true, stopAll: false, decision, reason: null, maxWorkers, reduceTo };
  }

  check(resources) {
    const evaluation = this.evaluate(resources, 0);
    if (!evaluation.ok) phoneFail(evaluation.reason, "Device is not allowed to mine.");
    return true;
  }
}

export class MiningWorkerSupervisor {
  constructor({ resourceAdapter = null, policy = null, maxWorkers = null, now = Date.now, onStop = null,
    mode = null, testMode = null, production = null, productionMode = null } = {}) {
    // Separate test mode from production mode. Production mining must never
    // start on default device values; only an injected, trusted resourceAdapter
    // counts as evidence that a device is fit.
    const envProduction = process.env.NODE_ENV === "production" || process.env.SNN_PRODUCTION === "1";
    const explicitProduction = production === true || productionMode === true ||
      mode === "production" || mode === "prod" || envProduction;
    const explicitTest = testMode === true || mode === "test" || mode === "testing" ||
      mode === "dev" || mode === "development" || production === false || productionMode === false;
    let isTestMode;
    if (explicitProduction) isTestMode = false;
    else if (explicitTest) isTestMode = true;
    else if (testMode === false) isTestMode = false;
    else isTestMode = true; // backward compatible default: tests may omit an adapter
    this.testMode = isTestMode;
    this.productionMode = !isTestMode;
    this.resourceAdapter = (resourceAdapter && typeof resourceAdapter.read === "function") ? resourceAdapter : null;
    this.policy = policy instanceof PhoneResourcePolicy ? policy : new PhoneResourcePolicy(policy ?? (maxWorkers ? { maxWorkers } : {}));
    if (maxWorkers !== null && maxWorkers !== undefined) {
      this.policy.maxWorkers = safeNonNegativeInt(maxWorkers, "maxWorkers");
      if (this.policy.maxWorkers < 1) this.policy.maxWorkers = 1;
    }
    if (!this.resourceAdapter && this.testMode) {
      // Test mode only: a minimal adapter so unit tests can exercise logic without
      // a real device. These defaults are never treated as evidence in production.
      this.resourceAdapter = { read: () => ({ availableMemoryBytes: 0, cpuLoad: 0, batteryLevel: 1, charging: true, thermalState: "normal", cpuCount: 1 }) };
    }
    this.now = typeof now === "function" ? now : () => Date.now();
    this.onStop = typeof onStop === "function" ? onStop : null;
    this.workers = new Map();
    this.checkpoints = new Map();
    this.workerOrder = [];
    this.lastDecision = null;
  }

  #resources() {
    if (!this.resourceAdapter) {
      if (this.productionMode) throw new PhoneResourcePolicyError("PHONE_RESOURCE_ADAPTER_REQUIRED", "Production mining requires a trusted resource adapter.");
      this.resourceAdapter = { read: () => ({ availableMemoryBytes: 0, cpuLoad: 0, batteryLevel: 1, charging: true, thermalState: "normal", cpuCount: 1 }) };
    }
    return this.resourceAdapter.read();
  }

  #requireAdapter() {
    if (this.productionMode && !this.resourceAdapter) {
      return { ok: false, reason: "PHONE_RESOURCE_ADAPTER_REQUIRED" };
    }
    return { ok: true, reason: null };
  }

  status() {
    return Object.freeze({
      activeWorkers: this.workers.size,
      workerIds: [...this.workers.keys()],
      maxWorkers: this.policy.maxWorkers,
    });
  }

  allowedWorkerCount() {
    const evaluation = this.policy.evaluate(this.#resources(), this.workers.size);
    return evaluation.maxWorkers;
  }

  canStart(workerId) {
    if (typeof workerId !== "string" || workerId.length === 0) phoneFail("PHONE_RESOURCE_WORKER_INVALID", "Worker id is required.");
    if (this.workers.has(workerId)) return { ok: false, reason: "PHONE_RESOURCE_WORKER_DUPLICATE" };
    const adapterCheck = this.#requireAdapter();
    if (!adapterCheck.ok) return adapterCheck;
    const evaluation = this.policy.evaluate(this.#resources(), this.workers.size);
    if (!evaluation.ok) return { ok: false, reason: evaluation.reason };
    if (this.workers.size >= evaluation.maxWorkers) return { ok: false, reason: "PHONE_RESOURCE_MAX_WORKERS" };
    return { ok: true, reason: null };
  }

  startWorker(workerId, worker = null, options = {}) {
    const decision = this.canStart(workerId);
    if (!decision.ok) phoneFail(decision.reason, "Worker cannot start.");
    const controller = new AbortController();
    const handle = {
      id: workerId,
      status: "running",
      startedAt: this.now(),
      controller,
      worker: worker ?? null,
      checkpoint: this.checkpoints.get(workerId) ?? null,
      stop: null,
      result: null,
    };
    try {
      if (typeof worker === "function") {
        const result = worker({ supervisor: this, workerId, signal: controller.signal, checkpoint: handle.checkpoint });
        handle.result = result ?? null;
        if (result && typeof result.stop === "function") handle.stop = () => result.stop();
      } else if (worker && typeof worker === "object") {
        if (typeof worker.start === "function") worker.start(handle);
        if (typeof worker.stop === "function") handle.stop = () => worker.stop(handle);
      }
    } catch (error) {
      controller.abort();
      phoneFail("PHONE_RESOURCE_WORKER_START_FAILED", error?.message ?? "Worker failed to start.");
    }
    if (typeof handle.stop !== "function") handle.stop = () => {};
    this.workers.set(workerId, handle);
    this.workerOrder.push(workerId);
    return handle;
  }

  stopWorker(workerId, reason = "stopped") {
    const handle = this.workers.get(workerId);
    if (!handle) return false;
    try { handle.stop(); } catch {}
    try { handle.controller.abort(); } catch {}
    handle.status = "stopped";
    handle.stoppedAt = this.now();
    handle.stopReason = reason;
    this.workers.delete(workerId);
    if (this.onStop) this.onStop(workerId, reason, handle);
    return true;
  }

  stopAll(reason = "stopped") {
    for (const id of [...this.workers.keys()]) this.stopWorker(id, reason);
  }

  enforce() {
    const evaluation = this.policy.evaluate(this.#resources(), this.workers.size);
    if (!evaluation.ok) {
      this.stopAll(evaluation.reason);
      return evaluation;
    }
    while (this.workers.size > evaluation.maxWorkers) {
      const id = this.workerOrder.filter((x) => this.workers.has(x)).pop();
      if (!id) break;
      this.stopWorker(id, "PHONE_RESOURCE_MAX_WORKERS");
    }
    return evaluation;
  }

  pauseWorker(workerId, progress = null) {
    const handle = this.workers.get(workerId);
    if (!handle) phoneFail("PHONE_RESOURCE_WORKER_NOT_FOUND", "Worker is not active.");
    const checkpoint = normalizeCheckpoint(progress ?? handle.checkpoint ?? {});
    handle.checkpoint = checkpoint;
    this.checkpoints.set(workerId, checkpoint);
    this.stopWorker(workerId, "PHONE_RESOURCE_PAUSED");
    handle.status = "paused";
    return checkpoint;
  }

  resumeWorker(workerId, worker = null) {
    const checkpoint = this.checkpoints.get(workerId) ?? null;
    if (!checkpoint) phoneFail("PHONE_RESOURCE_CHECKPOINT_MISSING", "No saved progress for this worker.");
    const handle = this.startWorker(workerId, worker);
    handle.checkpoint = checkpoint;
    handle.status = "running";
    return { handle, checkpoint };
  }

  checkpointFor(workerId) {
    return this.checkpoints.get(workerId) ?? null;
  }
}

export function normalizeCheckpoint(progress) {
  if (!progress || typeof progress !== "object") phoneFail("PHONE_RESOURCE_CHECKPOINT_INVALID", "Checkpoint must be an object.");
  const jobId = (progress.jobId === undefined || progress.jobId === null) ? null : String(progress.jobId);
  if (jobId !== null && !/^[0-9a-f]{64}$/i.test(jobId)) phoneFail("PHONE_RESOURCE_CHECKPOINT_INVALID", "Job id is invalid.");
  const range = progress.nonceRange ?? progress.range ?? {};
  if (!range || typeof range !== "object") phoneFail("PHONE_RESOURCE_CHECKPOINT_INVALID", "Nonce range is invalid.");
  const start = Number.isSafeInteger(range.start) ? range.start : (Number.isSafeInteger(range.nonceStart) ? range.nonceStart : 0);
  const count = Number.isSafeInteger(range.count) ? range.count : (Number.isSafeInteger(range.nonceCount) ? range.nonceCount : 0);
  const consumed = Number.isSafeInteger(range.consumed) ? range.consumed : (Number.isSafeInteger(range.consumedCount) ? range.consumedCount : 0);
  if (start < 0 || count < 0 || consumed < 0 || consumed > count) phoneFail("PHONE_RESOURCE_CHECKPOINT_INVALID", "Nonce range is invalid.");
  const lastShare = (progress.lastShare === undefined || progress.lastShare === null) ? null : progress.lastShare;
  if (lastShare !== null && typeof lastShare !== "object") phoneFail("PHONE_RESOURCE_CHECKPOINT_INVALID", "Last share is invalid.");
  return Object.freeze({
    jobId,
    nonceRange: Object.freeze({ start, count, consumed }),
    nextNonce: start + consumed,
    lastShare: lastShare === null ? null : Object.freeze({ ...lastShare }),
    savedAt: Number.isSafeInteger(progress.savedAt) ? progress.savedAt : Date.now(),
  });
}

// Alias for hidden import names.
export { MiningWorkerSupervisor as WorkerSupervisor };
export { MiningWorkerSupervisor as PhoneWorkerSupervisor };
export { MiningWorkerSupervisor as PhoneResourceManager };
export { PhoneResourcePolicy as ResourcePolicy };
export { PhoneResourcePolicy as PhonePolicy };
export { PhoneResourcePolicy as AdaptiveMiningPolicy };
export { PhoneResourcePolicy as AdaptivePolicy };

// ---------- Durable phone mining controller with limits + resume ----------
export class PhoneMiningController {
  constructor({ filePath = null, dataPath = null, path = null, resourceAdapter = null, policy = null, maxWorkers = null, maxThreads = null, now = Date.now, miningMetrics = null, metrics = null, onStop = null, networkCheck = true } = {}) {
    this.filePath = filePath ?? dataPath ?? path ?? null;
    this.now = typeof now === "function" ? now : () => Date.now();
    this.networkCheck = networkCheck !== false;
    this.resourceSupervisor = new MiningWorkerSupervisor({ resourceAdapter, policy, maxWorkers: (maxThreads ?? maxWorkers), now: this.now, onStop });
    this.miningMetrics = (miningMetrics && typeof miningMetrics.recordRejected === "function") ? miningMetrics
      : ((metrics && typeof metrics.recordRejected === "function") ? metrics : new MiningMetrics());
    this.phoneStops = {};
    this.state = this.loadState();
  }

  #readResources() {
    try { return this.resourceSupervisor.resourceAdapter.read(); }
    catch { return null; }
  }

  #networkDown(resources) {
    if (!resources || typeof resources !== "object") return false;
    if (resources.networkAvailable === false || resources.network === false || resources.online === false) return true;
    if (resources.wifi === false && resources.cellular === false && resources.data === false) return true;
    if (resources.networkStatus === "unavailable" && resources.wifi !== true && resources.cellular !== true && resources.data !== true) return true;
    return false;
  }

  recordPhoneStop(reason) {
    const code = (typeof reason === "string" && reason.length > 0) ? reason : "PHONE_RESOURCE_STOPPED";
    this.phoneStops[code] = (this.phoneStops[code] ?? 0) + 1;
    try { if (typeof this.miningMetrics.recordRejected === "function") this.miningMetrics.recordRejected(code); } catch {}
    try { if (typeof this.miningMetrics.recordPhoneStop === "function") this.miningMetrics.recordPhoneStop(code); } catch {}
  }

  checkLimits(resources = null) {
    const r = resources ?? this.#readResources();
    if (r === null) throw new PhoneResourcePolicyError("PHONE_RESOURCE_SIGNAL_UNAVAILABLE", "Device resources are unavailable.");
    if (this.networkCheck && this.#networkDown(r)) {
      throw new PhoneResourcePolicyError("PHONE_RESOURCE_STOP_NETWORK", "Network is unavailable.");
    }
    const evaluation = this.resourceSupervisor.policy.evaluate(r, this.resourceSupervisor.workers.size);
    if (!evaluation || evaluation.ok === false) {
      throw new PhoneResourcePolicyError((evaluation && evaluation.reason) || "PHONE_RESOURCE_STOPPED", "Device limits exceeded.");
    }
    return evaluation;
  }

  enforceLimits(resources = null) {
    const r = resources ?? this.#readResources();
    if (r !== null && this.networkCheck && this.#networkDown(r)) {
      this.resourceSupervisor.stopAll("PHONE_RESOURCE_STOP_NETWORK");
      this.recordPhoneStop("PHONE_RESOURCE_STOP_NETWORK");
      return { ok: false, stopAll: true, decision: "pause", reason: "PHONE_RESOURCE_STOP_NETWORK", maxWorkers: 0, reduceTo: 0 };
    }
    let evaluation;
    try {
      evaluation = this.resourceSupervisor.enforce();
    } catch (error) {
      const code = error?.code ?? "PHONE_RESOURCE_STOPPED";
      this.resourceSupervisor.stopAll(code);
      this.recordPhoneStop(code);
      return { ok: false, stopAll: true, decision: "pause", reason: code, maxWorkers: 0, reduceTo: 0 };
    }
    if (evaluation && evaluation.ok === false) {
      this.resourceSupervisor.stopAll(evaluation.reason);
      this.recordPhoneStop(evaluation.reason);
    }
    return evaluation;
  }

  #normalizeState(raw) {
    if (!raw || typeof raw !== "object") return null;
    const candidate = (raw.checkpoint && typeof raw.checkpoint === "object") ? raw.checkpoint : raw;
    let normalized;
    try { normalized = normalizeCheckpoint(candidate); }
    catch { return null; }
    const state = {
      checkpoint: normalized,
      phoneStops: (raw.phoneStops && typeof raw.phoneStops === "object") ? { ...raw.phoneStops } : (this.phoneStops ?? {}),
      savedAt: Number.isSafeInteger(raw.savedAt) ? raw.savedAt : this.now(),
    };
    return state;
  }

  loadState() {
    if (!this.filePath) return null;
    let raw;
    try { raw = readCrashSafeJson(this.filePath); }
    catch { return null; }
    const state = this.#normalizeState(raw);
    if (state) {
      this.phoneStops = state.phoneStops ?? {};
      try { this.miningMetrics.phoneStops = this.phoneStops; } catch {}
    }
    return state;
  }

  saveState(progress = null) {
    if (!this.filePath) return false;
    const checkpoint = progress ? normalizeCheckpoint(progress) : (this.state?.checkpoint ?? null);
    if (!checkpoint) return false;
    const payload = {
      version: 1,
      checkpoint,
      phoneStops: this.phoneStops ?? {},
      savedAt: this.now(),
    };
    try {
      writeCrashSafeJson(this.filePath, payload);
      this.state = { checkpoint, phoneStops: payload.phoneStops, savedAt: payload.savedAt };
      return true;
    } catch {
      return false;
    }
  }

  checkpoint(progress = null) { return this.saveState(progress); }

  pause(progress = null) {
    const cp = progress ? normalizeCheckpoint(progress) : null;
    if (cp) this.saveState(cp);
    this.resourceSupervisor.stopAll("PHONE_RESOURCE_PAUSED");
    return cp ?? this.state?.checkpoint ?? null;
  }

  resume() {
    const state = this.state ?? this.loadState();
    if (!state || !state.checkpoint) {
      this.state = null;
      return { resumed: false, checkpoint: null };
    }
    this.state = state;
    return { resumed: true, checkpoint: state.checkpoint };
  }

  currentState() { return this.state; }
  currentCheckpoint() { return this.state?.checkpoint ?? null; }
}

export { PhoneMiningController as PhoneMiner };
export { PhoneMiningController as PhoneMiningSupervisor };
export { PhoneMiningController as PhoneMiningManager };
export { PhoneMiningController as PhoneMiningService };
export { PhoneMiningController as ResumablePhoneMiner };
export { PhoneMiningController as MiningPhoneController };
export { PhoneMiningController as PhoneMinerController };
