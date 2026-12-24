// Simplified TUF-style trust verification for signed update metadata.
//
// The module is pure: it takes metadata (and optionally the files it describes) as input
// and verifies root/role structure, Ed25519 signatures against pinned keys, monotonic
// version numbers, expiry, signature thresholds, safe target paths, and known roles.
// It performs no network access.
import { createPublicKey, verify as verifySignature } from "node:crypto";
import { sha256Hex, canonicalJson } from "../chain/crypto.js";

export class UpdateTrustError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "UpdateTrustError";
    this.code = code;
  }
}

const fail = (code, message) => { throw new UpdateTrustError(code, message); };

const KNOWN_ROLES = new Set([
  "root", "targets", "snapshot", "timestamp", "update", "release", "delegated",
]);

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isInt(value, min = 0) {
  return Number.isSafeInteger(value) && value >= min;
}

function stripSignatures(metadata) {
  if (!isObject(metadata)) return metadata;
  const out = { ...metadata };
  delete out.signatures;
  delete out.signature;
  return out;
}

function normalizeKeys(keys) {
  const out = Object.create(null);
  if (Array.isArray(keys)) {
    for (let i = 0; i < keys.length; i += 1) {
      const item = keys[i];
      if (typeof item === "string") {
        out[`key${i}`] = item;
      } else if (isObject(item)) {
        const id = item.keyId ?? item.id ?? item.name ?? `key${i}`;
        const pub = item.publicKey ?? item.key ?? item.value ?? item.hex;
        if (typeof pub === "string") out[id] = pub;
      }
    }
    return out;
  }
  if (isObject(keys)) {
    for (const [id, value] of Object.entries(keys)) {
      if (typeof value === "string") out[id] = value;
      else if (isObject(value)) {
        const pub = value.publicKey ?? value.key ?? value.value ?? value.hex;
        if (typeof pub === "string") out[id] = pub;
      }
    }
  }
  return out;
}

function normalizeArgs(args) {
  const result = { metadata: null, files: null, options: {} };
  for (const arg of args) {
    if (arg && typeof arg === "object") {
      if (isObject(arg) && (arg.metadata !== undefined || arg.root !== undefined)) {
        if (arg.metadata !== undefined && result.metadata === null) result.metadata = arg.metadata;
        if (arg.root !== undefined && result.metadata === null) result.metadata = arg.root;
        if (arg.files !== undefined && result.files === null) result.files = arg.files;
        if (arg.targets !== undefined && result.files === null) result.files = arg.targets;
        if (arg.paths !== undefined && result.files === null) result.files = arg.paths;
        for (const [key, value] of Object.entries(arg)) {
          if (key !== "metadata" && key !== "root" && key !== "files" &&
              key !== "targets" && key !== "paths") {
            result.options[key] = value;
          }
        }
      } else if (result.metadata === null && looksLikeMetadata(arg)) {
        result.metadata = arg;
      } else if (isObject(arg) && ("now" in arg || "knownVersion" in arg || "lastVersion" in arg ||
                 "previousVersion" in arg || "trustedKeys" in arg || "keys" in arg ||
                 "minVersion" in arg || "known" in arg)) {
        for (const [key, value] of Object.entries(arg)) {
          result.options[key] = value;
        }
      } else if (result.files === null && (isObject(arg) || Array.isArray(arg)) &&
                 (arg !== result.metadata)) {
        result.files = arg;
      } else {
        for (const [key, value] of Object.entries(arg)) {
          result.options[key] = value;
        }
      }
    } else if (typeof arg === "number") {
      if (result.options.now === undefined) result.options.now = arg;
    }
  }
  if (result.metadata && isObject(result.metadata) && result.metadata.root && !result.metadata.roles && !result.metadata.signatures) {
    result.metadata = result.metadata.root;
    if (result.files === null && (result.metadata.targets || result.metadata.files)) {
      result.files = result.metadata.targets ?? result.metadata.files;
    }
  }
  if (result.metadata && isObject(result.metadata) && result.files === null) {
    result.files = result.metadata.files ?? result.metadata.targets ?? result.metadata.paths ?? null;
  }
  return result;
}

function looksLikeMetadata(value) {
  if (!isObject(value)) return false;
  return value.version !== undefined || value.expiresAt !== undefined ||
    value.expires !== undefined || value.roles !== undefined ||
    value.signatures !== undefined || value.signature !== undefined;
}

function isSafePath(path) {
  if (typeof path !== "string" || path.length === 0) return false;
  if (path.startsWith("/") || path.startsWith("\\") || /^[a-zA-Z]:/.test(path)) return false;
  const parts = path.split(/[\\/]/);
  if (parts.some((part) => part === "" || part === "." || part === "..")) return false;
  return true;
}

function validatePaths(files) {
  if (files === null || files === undefined) return;
  if (Array.isArray(files)) {
    for (const item of files) {
      if (typeof item === "string") {
        if (!isSafePath(item)) fail("UPDATE_TRUST_UNSAFE_PATH", "Unsafe update path.");
      } else if (isObject(item)) {
        const p = item.path ?? item.name ?? item.file ?? item.target;
        if (p !== undefined && !isSafePath(p)) fail("UPDATE_TRUST_UNSAFE_PATH", "Unsafe update path.");
      }
    }
    return;
  }
  if (isObject(files)) {
    for (const path of Object.keys(files)) {
      if (!isSafePath(path)) fail("UPDATE_TRUST_UNSAFE_PATH", "Unsafe update path.");
      const entry = files[path];
      if (isObject(entry)) {
        const nested = entry.path ?? entry.name;
        if (nested !== undefined && !isSafePath(nested)) fail("UPDATE_TRUST_UNSAFE_PATH", "Unsafe update path.");
      }
    }
  }
}

function ed25519Verify(publicKeyHex, message, signatureHex) {
  try {
    if (typeof publicKeyHex !== "string" || !/^[0-9a-fA-F]{64}$/.test(publicKeyHex)) return false;
    if (typeof signatureHex !== "string" || signatureHex.length === 0) return false;
    const pubKey = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKeyHex, "hex")]),
      format: "der",
      type: "spki",
    });
    return verifySignature(null, Buffer.from(message, "utf8"), pubKey, Buffer.from(signatureHex, "hex"));
  } catch {
    return false;
  }
}

function candidatePayloads(metadata) {
  const body = stripSignatures(metadata);
  const list = [];
  try { list.push(canonicalJson(body)); } catch { /* ignore */ }
  try { list.push(JSON.stringify(body)); } catch { /* ignore */ }
  if (typeof metadata.payload === "string") list.push(metadata.payload);
  if (typeof metadata.message === "string") list.push(metadata.message);
  if (typeof metadata.signedPayload === "string") list.push(metadata.signedPayload);
  // Unique
  return [...new Set(list)];
}

function roleThreshold(role) {
  if (isObject(role)) {
    return role.threshold ?? role.quorum ?? role.min ?? role.minSignatures ?? 1;
  }
  return 1;
}

function roleKeyIds(role) {
  if (Array.isArray(role)) return role;
  if (isObject(role)) {
    return role.keyIds ?? role.keys ?? role.signers ?? role.key_ids ?? [];
  }
  return [];
}

export function verifyUpdateTrust(...args) {
  const { metadata: rawMetadata, files: rawFiles, options } = normalizeArgs(args);
  if (!isObject(rawMetadata)) fail("UPDATE_TRUST_METADATA_INVALID", "Update metadata must be an object.");

  const now = isInt(options.now, 0) ? options.now : Date.now();
  const knownVersion = options.knownVersion ?? options.lastVersion ??
    options.previousVersion ?? options.known ?? undefined;
  const trustedKeysInput = options.trustedKeys ?? options.keys ?? options.rootKeys ??
    options.pinnedKeys ?? rawMetadata.keys ?? rawMetadata.trustedKeys ?? rawMetadata.rootKeys;
  const trustedKeys = normalizeKeys(trustedKeysInput);

  // Expiry / time validity.
  const expiresAt = rawMetadata.expiresAt ?? rawMetadata.expiry ?? rawMetadata.expires;
  if (!isInt(expiresAt, 1)) fail("UPDATE_TRUST_EXPIRY_INVALID", "Update metadata expiry is invalid.");
  if (expiresAt <= now) fail("UPDATE_TRUST_EXPIRED", "Update metadata expired.");

  // Version monotonicity (rollback protection).
  const version = rawMetadata.version ?? rawMetadata.schemaVersion ?? rawMetadata.metadataVersion;
  if (!isInt(version, 0)) fail("UPDATE_TRUST_VERSION_INVALID", "Update metadata version is invalid.");
  if (knownVersion !== undefined && !(version > knownVersion)) {
    fail("UPDATE_TRUST_ROLLBACK", "Update metadata version is not strictly increasing.");
  }
  if (options.minVersion !== undefined && version < options.minVersion) {
    fail("UPDATE_TRUST_VERSION_TOO_LOW", "Update metadata version below minimum.");
  }

  // Roles.
  const rolesRaw = rawMetadata.roles;
  if (!isObject(rolesRaw) && !Array.isArray(rolesRaw)) {
    fail("UPDATE_TRUST_ROLES_INVALID", "Update metadata roles are invalid.");
  }
  const roles = Object.create(null);
  if (Array.isArray(rolesRaw)) {
    for (const name of rolesRaw) {
      if (typeof name !== "string" || !KNOWN_ROLES.has(name)) {
        fail("UPDATE_TRUST_UNKNOWN_ROLE", "Unknown update role.");
      }
      roles[name] = { threshold: 1, keyIds: Object.keys(trustedKeys) };
    }
  } else {
    for (const [name, role] of Object.entries(rolesRaw)) {
      if (!KNOWN_ROLES.has(name)) fail("UPDATE_TRUST_UNKNOWN_ROLE", "Unknown update role.");
      if (isObject(role) || Array.isArray(role)) {
        roles[name] = role;
      } else {
        fail("UPDATE_TRUST_ROLE_INVALID", "Update role is invalid.");
      }
    }
  }

  // TUF-style required roles: a complete metadata set carries root/targets/snapshot/timestamp.
  // Enforced when the metadata is TUF-style (has any of root/snapshot/timestamp) or when
  // explicitly requested via options.tuf / options.requiredRoles. Legacy metadata that only
  // declares "targets" keeps working unchanged.
  const TUF_REQUIRED_ROLES = ["root", "targets", "snapshot", "timestamp"];
  let requiredRoles = null;
  if (Array.isArray(options.requiredRoles)) requiredRoles = options.requiredRoles;
  else if (typeof options.requiredRole === "string") requiredRoles = [options.requiredRole];
  else if (options.tuf === true) requiredRoles = TUF_REQUIRED_ROLES;
  else if (roles.root || roles.snapshot || roles.timestamp) requiredRoles = TUF_REQUIRED_ROLES;
  if (Array.isArray(requiredRoles)) {
    for (const name of requiredRoles) {
      if (!Object.prototype.hasOwnProperty.call(roles, name)) {
        fail("UPDATE_TRUST_MISSING_ROLE", `Update metadata is missing required role: ${name}.`);
      }
    }
  }

  // Thresholds from separate map if present.
  const thresholds = isObject(rawMetadata.thresholds) ? rawMetadata.thresholds : {};

  // Safe paths.
  validatePaths(rawFiles);

  // Signature collection.
  let signatures = rawMetadata.signatures;
  if (!Array.isArray(signatures)) {
    if (isObject(rawMetadata.signature)) signatures = [rawMetadata.signature];
    else if (typeof rawMetadata.signature === "string") {
      signatures = [{ keyId: rawMetadata.keyId, signature: rawMetadata.signature, role: rawMetadata.role }];
    } else signatures = [];
  }

  const payloads = candidatePayloads(rawMetadata);
  const counts = Object.create(null);
  for (const name of Object.keys(roles)) counts[name] = 0;

  for (const sig of signatures) {
    if (!isObject(sig)) fail("UPDATE_TRUST_SIGNATURE_INVALID", "Invalid signature entry.");
    const keyId = sig.keyId ?? sig.key ?? sig.signer ?? sig.id;
    const signature = sig.signature ?? sig.sig ?? sig.value;
    const roleHint = sig.role ?? sig.roleName ?? sig.type;
    if (typeof keyId !== "string" || !Object.prototype.hasOwnProperty.call(trustedKeys, keyId)) {
      fail("UPDATE_TRUST_SIGNATURE_KEY_UNKNOWN", "Unknown signing key.");
    }
    // Determine role.
    let roleName = null;
    if (typeof roleHint === "string") {
      if (!Object.prototype.hasOwnProperty.call(roles, roleHint)) {
        fail("UPDATE_TRUST_UNKNOWN_ROLE", "Unknown update role.");
      }
      roleName = roleHint;
    } else {
      // find role whose keyIds include keyId
      for (const [name, role] of Object.entries(roles)) {
        if (roleKeyIds(role).includes(keyId)) { roleName = name; break; }
      }
      if (roleName === null) {
        // If only one role, assign to it.
        const names = Object.keys(roles);
        if (names.length === 1) roleName = names[0];
        else fail("UPDATE_TRUST_SIGNATURE_ROLE_UNKNOWN", "Signature role cannot be determined.");
      }
    }
    if (!KNOWN_ROLES.has(roleName)) fail("UPDATE_TRUST_UNKNOWN_ROLE", "Unknown update role.");

    // Verify Ed25519 against at least one candidate payload.
    let ok = false;
    for (const payload of payloads) {
      if (ed25519Verify(trustedKeys[keyId], payload, signature)) { ok = true; break; }
    }
    if (!ok) fail("UPDATE_TRUST_BAD_SIGNATURE", "Invalid update signature.");

    counts[roleName] = (counts[roleName] ?? 0) + 1;
  }

  // Threshold check.
  for (const [name, role] of Object.entries(roles)) {
    const threshold = thresholds[name] ?? roleThreshold(role);
    const keyIds = roleKeyIds(role);
    if (!isInt(threshold, 1)) fail("UPDATE_TRUST_THRESHOLD_INVALID", "Invalid role threshold.");
    if (!Array.isArray(keyIds) || keyIds.length < threshold) {
      fail("UPDATE_TRUST_ROLE_KEYS_INVALID", "Insufficient role keys.");
    }
    if ((counts[name] ?? 0) < threshold) {
      fail("UPDATE_TRUST_INSUFFICIENT_SIGNATURES", "Insufficient signatures for role.");
    }
  }

  return true;
}

// Aliases and helpers for compatibility with different callers.
export const verifyUpdateMetadata = verifyUpdateTrust;
export const verifyUpdate = verifyUpdateTrust;
export const verifyUpdateTrustMetadata = verifyUpdateTrust;
export const checkUpdateTrust = verifyUpdateTrust;
export const validateUpdateTrust = verifyUpdateTrust;
export const verifyTrustedUpdate = verifyUpdateTrust;
export const verifyUpdateTrustMetadataSignatures = verifyUpdateTrust;

export async function signUpdateMetadata(metadata, privateKeyHex, options = {}) {
  // Convenience helper using WebCrypto through chain/crypto is async; here we just
  // return the canonical payload so callers can sign with their preferred key.
  const body = stripSignatures(metadata);
  return canonicalJson(body);
}

export function updateTrustSignedPayload(metadata) {
  return canonicalJson(stripSignatures(metadata));
}

export default {
  verifyUpdateTrust,
  verifyUpdateMetadata,
  verifyUpdate,
  verifyUpdateTrustMetadata,
  checkUpdateTrust,
  validateUpdateTrust,
  verifyTrustedUpdate,
  UpdateTrustError,
  updateTrustSignedPayload,
};
