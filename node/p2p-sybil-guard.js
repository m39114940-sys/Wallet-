// Sybil and spam resistance for P2P: per-address and per-network limits, plus
// an admission charge that must not exceed consensus or mempool budgets.

export const DEFAULT_PER_IP_LIMIT = 8;
export const DEFAULT_PER_SUBNET_LIMIT = 32;
export const DEFAULT_GLOBAL_LIMIT = 1000;

function fail(code) {
  const error = new TypeError(code);
  error.code = code;
  throw error;
}

export class SybilGuard {
  constructor({ perIpLimit = DEFAULT_PER_IP_LIMIT, perSubnetLimit = DEFAULT_PER_SUBNET_LIMIT, globalLimit = DEFAULT_GLOBAL_LIMIT } = {}) {
    if (!Number.isSafeInteger(perIpLimit) || perIpLimit < 1) fail("P2P_SYBIL_CONFIG_INVALID");
    if (!Number.isSafeInteger(perSubnetLimit) || perSubnetLimit < 1) fail("P2P_SYBIL_CONFIG_INVALID");
    if (!Number.isSafeInteger(globalLimit) || globalLimit < 1) fail("P2P_SYBIL_CONFIG_INVALID");
    this.perIpLimit = perIpLimit;
    this.perSubnetLimit = perSubnetLimit;
    this.globalLimit = globalLimit;
    this.byIp = new Map();
    this.bySubnet = new Map();
    this.total = 0;
  }

  #subnetOf(ip) {
    if (typeof ip !== "string" || ip.length === 0) fail("P2P_SYBIL_IP_INVALID");
    if (ip.includes(":")) return ip.split(":").slice(0, 3).join(":");
    const parts = ip.split(".");
    if (parts.length !== 4) fail("P2P_SYBIL_IP_INVALID");
    return parts.slice(0, 3).join(".");
  }

  admit(ip) {
    if (typeof ip !== "string" || ip.length === 0) fail("P2P_SYBIL_IP_INVALID");
    const subnet = this.#subnetOf(ip);
    const ipCount = this.byIp.get(ip) ?? 0;
    const subnetCount = this.bySubnet.get(subnet) ?? 0;
    if (ipCount >= this.perIpLimit) fail("P2P_SYBIL_IP_LIMIT_EXCEEDED");
    if (subnetCount >= this.perSubnetLimit) fail("P2P_SYBIL_SUBNET_LIMIT_EXCEEDED");
    if (this.total >= this.globalLimit) fail("P2P_SYBIL_GLOBAL_LIMIT_EXCEEDED");
    this.byIp.set(ip, ipCount + 1);
    this.bySubnet.set(subnet, subnetCount + 1);
    this.total += 1;
    return true;
  }

  release(ip) {
    if (typeof ip !== "string" || ip.length === 0) fail("P2P_SYBIL_IP_INVALID");
    const subnet = this.#subnetOf(ip);
    const ipCount = this.byIp.get(ip) ?? 0;
    const subnetCount = this.bySubnet.get(subnet) ?? 0;
    if (ipCount > 0) this.byIp.set(ip, ipCount - 1);
    if (subnetCount > 0) this.bySubnet.set(subnet, subnetCount - 1);
    if (this.total > 0) this.total -= 1;
  }

  counts() {
    return { total: this.total, byIp: this.byIp.size, bySubnet: this.bySubnet.size };
  }
}

export function createSybilGuard(options = {}) {
  return new SybilGuard(options);
}

export const DEFAULT_CONSENSUS_BUDGET = 1000;
export const DEFAULT_MEMPOOL_BUDGET = 5000;

export class AdmissionBudget {
  constructor({ consensusBudget = DEFAULT_CONSENSUS_BUDGET, mempoolBudget = DEFAULT_MEMPOOL_BUDGET } = {}) {
    if (!Number.isSafeInteger(consensusBudget) || consensusBudget < 1) fail("P2P_ADMISSION_BUDGET_INVALID");
    if (!Number.isSafeInteger(mempoolBudget) || mempoolBudget < 1) fail("P2P_ADMISSION_BUDGET_INVALID");
    this.consensusBudget = consensusBudget;
    this.mempoolBudget = mempoolBudget;
    this.consensusUsed = 0;
    this.mempoolUsed = 0;
  }

  charge({ consensus = 0, mempool = 0 } = {}) {
    if (!Number.isSafeInteger(consensus) || consensus < 0) fail("P2P_ADMISSION_CHARGE_INVALID");
    if (!Number.isSafeInteger(mempool) || mempool < 0) fail("P2P_ADMISSION_CHARGE_INVALID");
    if (this.consensusUsed + consensus > this.consensusBudget) fail("P2P_ADMISSION_CONSENSUS_BUDGET_EXCEEDED");
    if (this.mempoolUsed + mempool > this.mempoolBudget) fail("P2P_ADMISSION_MEMPOOL_BUDGET_EXCEEDED");
    this.consensusUsed += consensus;
    this.mempoolUsed += mempool;
    return true;
  }

  release({ consensus = 0, mempool = 0 } = {}) {
    this.consensusUsed = Math.max(0, this.consensusUsed - consensus);
    this.mempoolUsed = Math.max(0, this.mempoolUsed - mempool);
  }
}

export function createAdmissionBudget(options = {}) {
  return new AdmissionBudget(options);
}
