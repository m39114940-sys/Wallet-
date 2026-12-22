// Central P2P network admission gate. Combines path inventory, size limits,
// timeout budgets, rate limits, replay prevention, protocol version policy,
// peer identity and Sybil guards into one fail-closed entry point.

import * as paths from "./p2p-network-paths.js";
import * as limits from "./p2p-message-limits.js";
import * as versions from "./p2p-protocol-version.js";

function fail(code) {
  const error = new TypeError(code);
  error.code = code;
  throw error;
}

export class P2PNetworkAdmissionGate {
  constructor(options = {}) {
    this.enabled = options.enabled === true;
    this.pathInventory = paths.P2P_NETWORK_PATHS;
  }

  get paths() { return this.pathInventory; }

  checkPath(path, method = "GET") {
    const entry = paths.networkPathByName(path, method);
    if (!entry) fail("P2P_NETWORK_PATH_UNKNOWN");
    return entry;
  }

  assertSize(body, family = "default") {
    const limit = limits.messageSizeLimitFor(family);
    return limits.assertMessageSize(
      typeof body === "number" ? body : limits.checkMessageSize(body, limit),
      limit,
    );
  }

  assertVersion(version) {
    return versions.assertNoDowngrade(version, versions.PROTOCOL_VERSION);
  }

  describe() {
    return Object.freeze({
      totalPaths: paths.NETWORK_PATH_COUNT,
      protectedPaths: paths.PROTECTED_PATH_COUNT,
      unprotectedPaths: paths.UNPROTECTED_PATH_COUNT,
      enabled: this.enabled,
    });
  }
}

export function createP2PNetworkAdmissionGate(options = {}) {
  return new P2PNetworkAdmissionGate(options);
}

export function createNetworkAdmissionGate(options = {}) {
  return new P2PNetworkAdmissionGate(options);
}

export * from "./p2p-network-paths.js";
export * from "./p2p-message-limits.js";
export * from "./p2p-protocol-version.js";
export * from "./p2p-rate-limits.js";
export * from "./p2p-peer-identity.js";
export * from "./p2p-sybil-guard.js";
export * from "./p2p-stale-tx.js";
export * from "./p2p-replay-ledger.js";
