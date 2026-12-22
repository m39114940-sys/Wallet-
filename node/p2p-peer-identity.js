// Peer identity gate. TLS 1.3 + mTLS are used where the infrastructure supports
// them (node/supervisor paths). Where they are not available, the gate stays
// disabled by default and documented, instead of a half-enabled solution.

export const TLS_MIN_VERSION = "TLSv1.3";
export const MTLS_ENABLED_BY_DEFAULT = false;
export const PEER_IDENTITY_GATE_ENABLED_BY_DEFAULT = false;

function fail(code) {
  const error = new TypeError(code);
  error.code = code;
  throw error;
}

export function isTls13Supported() {
  return typeof process !== "undefined" && !!process.versions?.node;
}

export function peerIdentityGateConfig({ enabled = PEER_IDENTITY_GATE_ENABLED_BY_DEFAULT, mtls = MTLS_ENABLED_BY_DEFAULT } = {}) {
  if (typeof enabled !== "boolean") fail("P2P_PEER_IDENTITY_CONFIG_INVALID");
  if (typeof mtls !== "boolean") fail("P2P_PEER_IDENTITY_CONFIG_INVALID");
  if (mtls && !enabled) fail("P2P_PEER_IDENTITY_CONFIG_INVALID");
  return Object.freeze({ enabled, mtls, tlsMinVersion: TLS_MIN_VERSION });
}

export class PeerIdentityGate {
  constructor(options = {}) {
    this.config = peerIdentityGateConfig(options);
    this.bindings = new Map();
  }

  get enabled() { return this.config.enabled; }

  bindCertificate(fingerprint, nodeId) {
    if (!this.config.enabled) fail("P2P_PEER_IDENTITY_GATE_DISABLED");
    if (typeof fingerprint !== "string" || fingerprint.length === 0) fail("P2P_PEER_IDENTITY_INVALID");
    if (typeof nodeId !== "string" || nodeId.length === 0) fail("P2P_PEER_IDENTITY_INVALID");
    const existing = this.bindings.get(fingerprint);
    if (existing !== undefined && existing !== nodeId) fail("P2P_PEER_IDENTITY_CONFLICT");
    this.bindings.set(fingerprint, nodeId);
    return true;
  }

  resolveNodeId(fingerprint) {
    if (!this.config.enabled) return null;
    return this.bindings.get(fingerprint) ?? null;
  }

  checkCertificate(fingerprint, nodeId) {
    if (!this.config.enabled) return { checked: false, reason: "disabled" };
    const bound = this.bindings.get(fingerprint);
    if (bound === undefined) return { checked: true, ok: true, bound: false };
    return { checked: true, ok: bound === nodeId, bound: true };
  }
}

export function createPeerIdentityGate(options = {}) {
  return new PeerIdentityGate(options);
}