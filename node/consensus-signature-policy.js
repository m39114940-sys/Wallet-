// B124: consensus signature version policy.
// Every consensus message may state which signature suite it used. A path that
// requires the hybrid suite rejects a legacy-only message with an explicit
// downgrade code, so a verifier can never accept a weaker signature while it
// believes the stronger one is required. Message format stays unchanged: a
// message without a version field is treated as legacy, exactly as before.

export const CONSENSUS_SIGNATURE_VERSION_LEGACY = 1;
export const CONSENSUS_SIGNATURE_VERSION_HYBRID = 2;
export const CONSENSUS_SIGNATURE_DOWNGRADE_CODE = "CONSENSUS_SIGNATURE_DOWNGRADE_REJECTED";
export const CONSENSUS_SIGNATURE_VERSION_UNSUPPORTED_CODE = "CONSENSUS_SIGNATURE_VERSION_UNSUPPORTED";

export class ConsensusSignaturePolicyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ConsensusSignaturePolicyError";
    this.code = code;
  }
}

const fail = (code, message) => { throw new ConsensusSignaturePolicyError(code, message); };

const isKnownVersion = (version) =>
  version === CONSENSUS_SIGNATURE_VERSION_LEGACY || version === CONSENSUS_SIGNATURE_VERSION_HYBRID;

// The suite a path requires. Hybrid is required only when the node enables it
// AND the path can verify it.
export function requiredVersionForPath({ hybridEnabled, pathSupportsHybrid }) {
  return hybridEnabled && pathSupportsHybrid
    ? CONSENSUS_SIGNATURE_VERSION_HYBRID
    : CONSENSUS_SIGNATURE_VERSION_LEGACY;
}

// Version a message declares, defaulting to legacy for older senders.
export function declaredVersion(message) {
  const raw = message && typeof message === "object" ? message.signatureVersion : undefined;
  if (raw === undefined || raw === null) return CONSENSUS_SIGNATURE_VERSION_LEGACY;
  if (!Number.isSafeInteger(raw)) fail(CONSENSUS_SIGNATURE_VERSION_UNSUPPORTED_CODE, "signatureVersion must be an integer");
  return raw;
}

export function isDowngrade({ requiredVersion, suppliedVersion }) {
  return requiredVersion === CONSENSUS_SIGNATURE_VERSION_HYBRID &&
    suppliedVersion === CONSENSUS_SIGNATURE_VERSION_LEGACY;
}

// Throws ConsensusSignaturePolicyError on an unsupported version or a downgrade.
// legacyAllowed is only ever true while the compatibility window is open.
export function assertNoDowngrade({ requiredVersion, suppliedVersion, legacyAllowed = false }) {
  if (!isKnownVersion(suppliedVersion)) {
    fail(CONSENSUS_SIGNATURE_VERSION_UNSUPPORTED_CODE, `unsupported consensus signature version: ${suppliedVersion}`);
  }
  if (isDowngrade({ requiredVersion, suppliedVersion }) && !legacyAllowed) {
    fail(CONSENSUS_SIGNATURE_DOWNGRADE_CODE, "legacy signature is not accepted on a hybrid-required consensus path");
  }
  return suppliedVersion;
}

// One call for a verifier: read the declared version and enforce the path policy.
export function assertMessageSignatureVersion(message, { hybridEnabled, pathSupportsHybrid, legacyAllowed = false }) {
  const requiredVersion = requiredVersionForPath({ hybridEnabled, pathSupportsHybrid });
  return assertNoDowngrade({ requiredVersion, suppliedVersion: declaredVersion(message), legacyAllowed });
}
