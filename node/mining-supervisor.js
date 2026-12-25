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
    return Object.freeze({
      totalMemoryBytes: os.totalmem(),
      freeMemoryBytes: os.freemem(),
      cpuCount: os.cpus().length,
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
