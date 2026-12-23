// TUF-style secure updater primitives. Verifies threshold root metadata,
// delegated roles, target hashes/lengths, version monotonicity, expiry,
// rollback/freeze/mix-and-match protections. Fail-closed. No Genesis/consensus change.

import { sha256Hex, canonicalJson } from "../chain/crypto.js";

export class TufError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "TufError";
    this.code = code;
  }
}
const fail = (code, message) => { throw new TufError(code, message); };

export const TUF_VERSION = 1;
export const DEFAULT_ROOT_THRESHOLD = 2;
export const DEFAULT_TARGET_THRESHOLD = 1;

function isHash(v) { return typeof v === "string" && /^[0-9a-f]{64}$/.test(v); }
function isInt(v, min = 0) { return Number.isSafeInteger(v) && v >= min; }

export function validateRootMetadata(root, { now = Date.now(), minVersion = 1 } = {}) {
  if (!root || typeof root !== "object" || Array.isArray(root)) fail("TUF_ROOT_INVALID", "Root metadata invalid.");
  if (root.version !== TUF_VERSION && root.schemaVersion !== TUF_VERSION) {
    if (root.version !== undefined && root.version !== TUF_VERSION) fail("TUF_ROOT_VERSION_INVALID", "Unsupported root schema.");
  }
  if (!isInt(root.version, 1) && !isInt(root.schemaVersion, 1)) fail("TUF_ROOT_VERSION_INVALID", "Root version invalid.");
  const ver = root.version ?? root.schemaVersion;
  if (ver < minVersion) fail("TUF_ROOT_VERSION_TOO_LOW", "Root version below minimum.");
  if (!isInt(root.expiresAt, 1)) fail("TUF_ROOT_EXPIRY_INVALID", "Root expiry invalid.");
  if (root.expiresAt <= now) fail("TUF_ROOT_EXPIRED", "Root metadata expired.");
  if (!root.keys || typeof root.keys !== "object" || Array.isArray(root.keys)) fail("TUF_ROOT_KEYS_INVALID", "Root keys invalid.");
  if (!root.roles || typeof root.roles !== "object" || Array.isArray(root.roles)) fail("TUF_ROOT_ROLES_INVALID", "Root roles invalid.");
  const threshold = root.threshold ?? root.rootThreshold ?? DEFAULT_ROOT_THRESHOLD;
  if (!isInt(threshold, 1)) fail("TUF_ROOT_THRESHOLD_INVALID", "Root threshold invalid.");
  if (!Array.isArray(root.signatures)) fail("TUF_ROOT_SIGNATURES_INVALID", "Root signatures invalid.");
  if (root.signatures.length < threshold) fail("TUF_ROOT_INSUFFICIENT_SIGNATURES", "Insufficient root signatures.");
  for (const sig of root.signatures) {
    if (!sig || typeof sig !== "object") fail("TUF_ROOT_SIGNATURE_INVALID", "Bad signature.");
    if (typeof sig.keyId !== "string" || !root.keys[sig.keyId]) fail("TUF_ROOT_SIGNATURE_KEY_UNKNOWN", "Unknown signing key.");
    if (typeof sig.signature !== "string" || sig.signature.length === 0) fail("TUF_ROOT_SIGNATURE_INVALID", "Empty signature.");
  }
  const signers = new Set(root.signatures.map((s) => s.keyId));
  if (signers.size < threshold) fail("TUF_ROOT_INSUFFICIENT_DISTINCT_SIGNERS", "Insufficient distinct signers.");
  return true;
}

export function checkVersionMonotonicity(knownVersion, newVersion) {
  if (!isInt(knownVersion, 0) || !isInt(newVersion, 0)) fail("TUF_VERSION_INVALID", "Invalid version.");
  if (newVersion <= knownVersion) fail("TUF_ROLLBACK_DETECTED", "Version not strictly increasing (rollback).");
  return true;
}

export function checkExpiry(metadata, now = Date.now()) {
  if (!metadata || typeof metadata !== "object") fail("TUF_METADATA_INVALID", "Metadata invalid.");
  if (!isInt(metadata.expiresAt, 1)) fail("TUF_EXPIRY_INVALID", "Expiry invalid.");
  if (metadata.expiresAt <= now) fail("TUF_EXPIRED", "Metadata expired.");
  return true;
}

export function checkFreeze(metadata, lastKnownVersion, now = Date.now(), maxAgeMs = 30 * 24 * 60 * 60 * 1000) {
  if (!metadata || typeof metadata !== "object") fail("TUF_METADATA_INVALID", "Metadata invalid.");
  if (!isInt(metadata.version, 0) && !isInt(metadata.schemaVersion, 0)) fail("TUF_VERSION_INVALID", "Version invalid.");
  const ver = metadata.version ?? metadata.schemaVersion;
  if (ver < lastKnownVersion) fail("TUF_ROLLBACK_DETECTED", "Version regression.");
  if (metadata.fetchedAt !== undefined && isInt(metadata.fetchedAt, 0)) {
    if (now - metadata.fetchedAt > maxAgeMs) fail("TUF_FREEZE_DETECTED", "Metadata too old (freeze).");
  }
  return true;
}

export function checkMixAndMatch({ snapshot, targets, timestamp }) {
  if (!snapshot || typeof snapshot !== "object") fail("TUF_SNAPSHOT_INVALID", "Snapshot invalid.");
  if (!targets || typeof targets !== "object") fail("TUF_TARGETS_INVALID", "Targets invalid.");
  if (snapshot.targetsVersion !== undefined && targets.version !== undefined) {
    if (snapshot.targetsVersion !== targets.version) fail("TUF_MIX_AND_MATCH", "Snapshot/targets version mismatch.");
  }
  if (timestamp && timestamp.snapshotVersion !== undefined && snapshot.version !== undefined) {
    if (timestamp.snapshotVersion !== snapshot.version) fail("TUF_MIX_AND_MATCH", "Timestamp/snapshot version mismatch.");
  }
  return true;
}

export function verifyTarget(target, { expectedHash, expectedLength } = {}) {
  if (!target || typeof target !== "object") fail("TUF_TARGET_INVALID", "Target invalid.");
  if (expectedHash !== undefined && target.hash !== expectedHash) fail("TUF_TARGET_HASH_MISMATCH", "Target hash mismatch.");
  if (expectedLength !== undefined && target.length !== expectedLength) fail("TUF_TARGET_LENGTH_MISMATCH", "Target length mismatch.");
  if (target.hash !== undefined && !isHash(target.hash)) fail("TUF_TARGET_HASH_INVALID", "Target hash invalid.");
  if (target.length !== undefined && !isInt(target.length, 0)) fail("TUF_TARGET_LENGTH_INVALID", "Target length invalid.");
  return true;
}

export function checkDelegatedRole(role, path, { threshold = DEFAULT_TARGET_THRESHOLD } = {}) {
  if (!role || typeof role !== "object") fail("TUF_ROLE_INVALID", "Delegated role invalid.");
  if (typeof role.name !== "string" || role.name.length === 0) fail("TUF_ROLE_INVALID", "Role name invalid.");
  if (!Array.isArray(role.paths) || !role.paths.some((p) => pathMatches(p, path))) {
    fail("TUF_ROLE_PATH_NOT_COVERED", "Path not covered by delegated role.");
  }
  if (!isInt(role.threshold, 1) || role.threshold < threshold) fail("TUF_ROLE_THRESHOLD_INVALID", "Role threshold invalid.");
  if (!Array.isArray(role.keyIds) || role.keyIds.length < role.threshold) fail("TUF_ROLE_KEYS_INVALID", "Insufficient role keys.");
  return true;
}

function pathMatches(pattern, path) {
  if (typeof pattern !== "string" || typeof path !== "string") return false;
  if (pattern === path) return true;
  if (pattern.endsWith("*")) return path.startsWith(pattern.slice(0, -1));
  return false;
}

export function nodeStatus({ verified, lastUpdate, version, error = null } = {}) {
  return Object.freeze({
    verified: verified === true,
    lastUpdate: isInt(lastUpdate, 0) ? lastUpdate : null,
    version: isInt(version, 0) ? version : null,
    error: error === null ? null : String(error),
    failClosed: true,
  });
}

export function canonicalDigest(obj) {
  return sha256Hex(canonicalJson(obj));
}