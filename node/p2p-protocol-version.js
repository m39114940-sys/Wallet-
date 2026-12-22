// Protocol version policy for peer handshakes. A peer must advertise a supported
// version; older or unknown versions are rejected explicitly (fail-closed).
// No Genesis or consensus rule is changed by this module.

export const PROTOCOL_VERSION = 1;
export const MIN_SUPPORTED_PROTOCOL_VERSION = 1;
export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([1]);
export const ADMISSION_PROTOCOL_VERSION = 1;
export const ADMISSION_PROTOCOL_PURPOSE = "p2p-hello-v1";

function fail(code) {
  const error = new TypeError(code);
  error.code = code;
  throw error;
}

export function isSupportedProtocolVersion(version) {
  return SUPPORTED_PROTOCOL_VERSIONS.includes(version);
}

export function assertProtocolVersion(version) {
  if (typeof version !== "number" || !Number.isInteger(version)) fail("P2P_PROTOCOL_VERSION_INVALID");
  if (!isSupportedProtocolVersion(version)) fail("P2P_PROTOCOL_VERSION_UNSUPPORTED");
  if (version < PROTOCOL_VERSION) fail("P2P_PROTOCOL_DOWNGRADE_REJECTED");
  return version;
}

export function isDowngradeAttempt(peerVersion, localVersion = PROTOCOL_VERSION) {
  if (typeof peerVersion !== "number" || typeof localVersion !== "number") return true;
  return peerVersion < localVersion;
}

export function assertNoDowngrade(peerVersion, localVersion = PROTOCOL_VERSION) {
  if (isDowngradeAttempt(peerVersion, localVersion)) fail("P2P_PROTOCOL_DOWNGRADE_REJECTED");
  if (!isSupportedProtocolVersion(peerVersion)) fail("P2P_PROTOCOL_VERSION_UNSUPPORTED");
  return true;
}

export function negotiateProtocolVersion(peerVersion) {
  assertNoDowngrade(peerVersion, PROTOCOL_VERSION);
  return PROTOCOL_VERSION;
}

export function protocolVersionPolicy() {
  return Object.freeze({
    localVersion: PROTOCOL_VERSION,
    minSupported: MIN_SUPPORTED_PROTOCOL_VERSION,
    supported: SUPPORTED_PROTOCOL_VERSIONS,
    downgradePolicy: "reject",
  });
}