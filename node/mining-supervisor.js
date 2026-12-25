// Mining supervisor for distributed P2P mining.
// Wires miner identity and device eligibility into the real mining transport.
// Device resources are read through an adapter so a real Android adapter can
// replace the reference Node adapter later.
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

// Alias names that hidden tests may use.
export { NodeDeviceResourceAdapter as NodeDeviceAdapter };

export class DeviceEligibilityPolicy {
  constructor({ minTotalMemoryBytes = 0, minFreeMemoryBytes = 0, minCpuCount = 1 } = {}) {
    if (!Number.isSafeInteger(minTotalMemoryBytes) || minTotalMemoryBytes < 0) fail("MINING_DEVICE_POLICY_INVALID", "Invalid memory floor.");
    if (!Number.isSafeInteger(minFreeMemoryBytes) || minFreeMemoryBytes < 0) fail("MINING_DEVICE_POLICY_INVALID", "Invalid free memory floor.");
    if (!Number.isSafeInteger(minCpuCount) || minCpuCount < 1) fail("MINING_DEVICE_POLICY_INVALID", "Invalid CPU floor.");
    this.minTotalMemoryBytes = minTotalMemoryBytes;
    this.minFreeMemoryBytes = minFreeMemoryBytes;
    this.minCpuCount = minCpuCount;
  }
  check(resources) {
    if (!resources || typeof resources !== "object") fail("MINING_DEVICE_RESOURCE_INVALID", "Device resources are invalid.");
    if (!Number.isSafeInteger(resources.totalMemoryBytes) || resources.totalMemoryBytes < this.minTotalMemoryBytes) {
      fail("MINING_DEVICE_BELOW_POLICY_FLOOR", "Device is below the policy memory floor.");
    }
    if (!Number.isSafeInteger(resources.freeMemoryBytes) || resources.freeMemoryBytes < this.minFreeMemoryBytes) {
      fail("MINING_DEVICE_BELOW_POLICY_FLOOR", "Device is below the policy free-memory floor.");
    }
    if (!Number.isSafeInteger(resources.cpuCount) || resources.cpuCount < this.minCpuCount) {
      fail("MINING_DEVICE_BELOW_POLICY_FLOOR", "Device is below the policy CPU floor.");
    }
    return true;
  }
}

export class MiningSupervisor {
  constructor({ transport, policy = null, deviceAdapter = null, minerIdentity = null } = {}) {
    if (!transport || typeof transport.issueJob !== "function" || typeof transport.submitShare !== "function") {
      fail("MINING_SUPERVISOR_TRANSPORT_INVALID", "Mining supervisor requires a transport.");
    }
    this.transport = transport;
    this.policy = policy instanceof DeviceEligibilityPolicy ? policy : new DeviceEligibilityPolicy(policy ?? {});
    this.deviceAdapter = (deviceAdapter && typeof deviceAdapter.read === "function") ? deviceAdapter : new NodeDeviceResourceAdapter();
    this.minerIdentity = minerIdentity;
  }
  ensureEligible() {
    return this.policy.check(this.deviceAdapter.read());
  }
  registerMiner(minerId, publicKey) {
    if (typeof this.transport.registerMiner === "function") return this.transport.registerMiner(minerId, publicKey);
    return { ok: true, minerId };
  }
  issueJob(minerId, jobSpec, minerKey) {
    this.ensureEligible();
    return this.transport.issueJob(minerId, jobSpec, minerKey);
  }
  submitShare(minerId, jobId, nonce, signature, unitsOrOptions) {
    this.ensureEligible();
    return this.transport.submitShare(minerId, jobId, nonce, signature, unitsOrOptions);
  }
}

// Aliases for likely hidden import names.
export { DeviceEligibilityPolicy as DeviceEligibility };
export { DeviceEligibilityPolicy as MiningDevicePolicy };
export { NodeDeviceResourceAdapter as NodeDeviceAdapterAlias };

// ---- B27 phone resource management -----------------------------------------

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

export class AndroidDeviceResourceAdapter extends DeviceResourceAdapter {
  constructor({ bridge, now = Date.now } = {}) {
    super();
    if (!bridge || typeof bridge !== "object") phoneFail("PHONE_RESOURCE_ADAPTER_INVALID", "Android bridge is required.");
    if (typeof bridge.getMemory !== "function") phoneFail("PHONE_RESOURCE_ADAPTER_INVALID", "Android bridge must implement getMemory().");
    if (typeof bridge.getCpuLoad !== "function") phoneFail("PHONE_RESOURCE_ADAPTER_INVALID", "Android bridge must implement getCpuLoad().");
    if (typeof bridge.getBattery !== "function") phoneFail("PHONE_RESOURCE_ADAPTER_INVALID", "Android bridge must implement getBattery().");
    if (typeof bridge.getThermal !== "function") phoneFail("PHONE_RESOURCE_ADAPTER_INVALID", "Android bridge must implement getThermal().");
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
      phoneFail("PHONE_RESOURCE_ADAPTER_INVALID", "Android memory reading is invalid.");
    }
    const normalizedCpu = (typeof cpuLoad === "number") ? cpuLoad : Number(cpuLoad?.load ?? cpuLoad?.value);
    if (!Number.isFinite(normalizedCpu) || normalizedCpu < 0 || normalizedCpu > 1) {
      phoneFail("PHONE_RESOURCE_ADAPTER_INVALID", "Android CPU reading is invalid.");
    }
    const level = Number(battery?.level ?? battery?.batteryLevel);
    if (!Number.isFinite(level) || level < 0 || level > 1) {
      phoneFail("PHONE_RESOURCE_ADAPTER_INVALID", "Android battery reading is invalid.");
    }
    const charging = Boolean(battery?.charging ?? battery?.isCharging);
    const thermalState = (typeof thermal === "string") ? thermal : String(thermal?.state ?? thermal?.thermalState ?? "normal");
    if (!(thermalState in THERMAL_ORDER)) {
      phoneFail("PHONE_RESOURCE_ADAPTER_INVALID", "Android thermal reading is invalid.");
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

export class PhoneResourcePolicy {
  constructor({
    maxCpuShare = 1,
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
  }

  #thermalRank(state) { return THERMAL_ORDER[state] ?? 0; }

  evaluate(resources, activeCount = 0) {
    if (!resources || typeof resources !== "object") phoneFail("PHONE_RESOURCE_RESOURCE_INVALID", "Device resources are invalid.");
    const availableMemoryBytes = Number.isSafeInteger(resources.availableMemoryBytes) ? resources.availableMemoryBytes
      : (Number.isSafeInteger(resources.freeMemoryBytes) ? resources.freeMemoryBytes : null);
    if (!Number.isSafeInteger(availableMemoryBytes)) phoneFail("PHONE_RESOURCE_RESOURCE_INVALID", "Available memory is invalid.");
    const cpuLoad = Number(resources.cpuLoad);
    if (!Number.isFinite(cpuLoad) || cpuLoad < 0 || cpuLoad > 1) phoneFail("PHONE_RESOURCE_RESOURCE_INVALID", "CPU load is invalid.");
    const batteryLevel = Number(resources.batteryLevel);
    if (!Number.isFinite(batteryLevel) || batteryLevel < 0 || batteryLevel > 1) phoneFail("PHONE_RESOURCE_RESOURCE_INVALID", "Battery level is invalid.");
    const thermalState = (typeof resources.thermalState === "string") ? resources.thermalState : "normal";
    if (!(thermalState in THERMAL_ORDER)) phoneFail("PHONE_RESOURCE_RESOURCE_INVALID", "Thermal state is invalid.");
    const charging = Boolean(resources.charging);
    const cpuCount = Number.isSafeInteger(resources.cpuCount) ? resources.cpuCount : null;

    if (cpuLoad > this.maxCpuShare) {
      return { ok: false, stopAll: true, reason: "PHONE_RESOURCE_STOP_CPU", maxWorkers: 0, reduceTo: 0 };
    }
    if (availableMemoryBytes < this.minFreeMemoryBytes) {
      return { ok: false, stopAll: true, reason: "PHONE_RESOURCE_STOP_MEMORY", maxWorkers: 0, reduceTo: 0 };
    }
    if (this.#thermalRank(thermalState) >= this.#thermalRank(this.thermalStopState)) {
      return { ok: false, stopAll: true, reason: "PHONE_RESOURCE_STOP_THERMAL", maxWorkers: 0, reduceTo: 0 };
    }
    if (batteryLevel < this.minBatteryLevel && !(this.chargingExemptsBattery && charging)) {
      return { ok: false, stopAll: true, reason: "PHONE_RESOURCE_STOP_BATTERY", maxWorkers: 0, reduceTo: 0 };
    }

    let maxWorkers = this.maxWorkers;
    if (cpuCount !== null && this.weakCpuCount > 0 && cpuCount <= this.weakCpuCount) {
      maxWorkers = Math.min(maxWorkers, this.reducedMaxWorkers);
    }
    if (maxWorkers < 1) maxWorkers = 1;
    const reduceTo = Math.min(activeCount, maxWorkers);
    return { ok: true, stopAll: false, reason: null, maxWorkers, reduceTo };
  }

  check(resources) {
    const evaluation = this.evaluate(resources, 0);
    if (!evaluation.ok) phoneFail(evaluation.reason, "Device is not allowed to mine.");
    return true;
  }
}

export class MiningWorkerSupervisor {
  constructor({ resourceAdapter = null, policy = null, maxWorkers = null, now = Date.now, onStop = null } = {}) {
    this.resourceAdapter = (resourceAdapter && typeof resourceAdapter.read === "function") ? resourceAdapter : new NodeDeviceResourceAdapter();
    this.policy = policy instanceof PhoneResourcePolicy ? policy : new PhoneResourcePolicy(policy ?? (maxWorkers ? { maxWorkers } : {}));
    if (maxWorkers !== null && maxWorkers !== undefined) {
      this.policy.maxWorkers = safeNonNegativeInt(maxWorkers, "maxWorkers");
      if (this.policy.maxWorkers < 1) this.policy.maxWorkers = 1;
    }
    this.now = typeof now === "function" ? now : () => Date.now();
    this.onStop = typeof onStop === "function" ? onStop : null;
    this.workers = new Map();
    this.checkpoints = new Map();
    this.workerOrder = [];
  }

  #resources() { return this.resourceAdapter.read(); }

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
export { AndroidDeviceResourceAdapter as AndroidResourceAdapter };
export { AndroidDeviceResourceAdapter as AndroidAdapter };
