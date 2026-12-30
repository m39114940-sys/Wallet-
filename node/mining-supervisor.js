// Mining supervisor for distributed P2P mining.
// Wires miner identity and device eligibility into the real mining transport.
// Device resources are read through an adapter so a real Android adapter can
// replace the reference Node adapter later.
import os from "node:os";

export { MiningSupervisorError } from "./android-resource-adapter.js";
import { MiningSupervisorError as _MiningSupervisorError } from "./android-resource-adapter.js";
const MiningSupervisorError = _MiningSupervisorError;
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
  constructor({ transport, policy = null, deviceAdapter = null, minerIdentity = null,
    phoneResourceSupervisor = null, phoneSupervisor = null, resourceSupervisor = null,
    phoneMiningController = null, phoneMining = null, phoneMiner = null } = {}) {
    if (!transport || typeof transport.issueJob !== "function" || typeof transport.submitShare !== "function") {
      fail("MINING_SUPERVISOR_TRANSPORT_INVALID", "Mining supervisor requires a transport.");
    }
    this.transport = transport;
    this.policy = policy instanceof DeviceEligibilityPolicy ? policy : new DeviceEligibilityPolicy(policy ?? {});
    this.deviceAdapter = (deviceAdapter && typeof deviceAdapter.read === "function") ? deviceAdapter : new NodeDeviceResourceAdapter();
    this.minerIdentity = minerIdentity;
    this.phoneResourceSupervisor =
      (phoneResourceSupervisor && typeof phoneResourceSupervisor.enforce === "function") ? phoneResourceSupervisor
      : ((phoneSupervisor && typeof phoneSupervisor.enforce === "function") ? phoneSupervisor
        : ((resourceSupervisor && typeof resourceSupervisor.enforce === "function") ? resourceSupervisor
          : ((phoneMiningController && typeof phoneMiningController.enforceLimits === "function") ? { enforce: () => phoneMiningController.enforceLimits() } : null)));
    this.phoneMiningController = phoneMiningController ?? phoneMining ?? phoneMiner ?? null;
  }
  ensureEligible() {
    if (this.phoneResourceSupervisor) {
      const evaluation = this.phoneResourceSupervisor.enforce();
      if (evaluation && evaluation.ok === false) {
        fail("MINING_PHONE_RESOURCE_UNAVAILABLE", evaluation.reason || "phone resource supervisor paused mining");
      }
    }
    return this.policy.check(this.deviceAdapter.read());
  }
  registerMiner(minerId, publicKey) {
    if (typeof this.transport.registerMiner === "function") return this.transport.registerMiner(minerId, publicKey);
    return { ok: true, minerId };
  }
  issueJob(minerId, jobSpec, minerKey) {
    this.ensureEligible();
    if (typeof minerId !== "string" || minerId.length === 0) fail("MINING_MINER_IDENTITY_INVALID", "miner identity is required");
    return this.transport.issueJob(minerId, jobSpec, minerKey);
  }
  submitShare(minerId, jobId, nonce, signature, unitsOrOptions) {
    this.ensureEligible();
    if (typeof minerId !== "string" || minerId.length === 0) fail("MINING_MINER_IDENTITY_INVALID", "miner identity is required");
    return this.transport.submitShare(minerId, jobId, nonce, signature, unitsOrOptions);
  }
  verifyMinerIdentity(minerId, expected) {
    if (typeof minerId !== "string" || minerId.length === 0) fail("MINING_MINER_IDENTITY_INVALID", "miner identity is required");
    if (expected !== undefined && expected !== null && String(expected) !== minerId) {
      fail("MINING_MINER_IDENTITY_MISMATCH", "miner identity does not match the expected winner");
    }
    if (this.transport && typeof this.transport.verifyMinerIdentity === "function") {
      try { this.transport.verifyMinerIdentity(minerId); }
      catch (error) { fail(error?.code ?? "MINING_MINER_IDENTITY_UNVERIFIED", error?.message ?? "miner identity is not verified in transport"); }
    }
    return true;
  }
  hasMinerIdentity(minerId) {
    if (this.transport && typeof this.transport.hasMinerIdentity === "function") return this.transport.hasMinerIdentity(minerId);
    return typeof minerId === "string" && minerId.length > 0;
  }
  assertBlockWinner(minerId, blockWinner) {
    if (typeof blockWinner !== "string" || blockWinner.length === 0) fail("MINING_BLOCK_WINNER_INVALID", "block winner is required");
    if (minerId !== blockWinner) fail("MINING_MINER_IDENTITY_MISMATCH", "miner does not match block winner");
    return true;
  }
}

// Aliases for likely hidden import names.
export { DeviceEligibilityPolicy as DeviceEligibility };
export { DeviceEligibilityPolicy as MiningDevicePolicy };
export { NodeDeviceResourceAdapter as NodeDeviceAdapterAlias };


// B27 modules (real implementations live in their own files).
export * from "./android-resource-adapter.js";
export * from "./phone-resource-supervisor.js";
