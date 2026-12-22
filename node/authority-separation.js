// Validation that the four Witness v2 authorities/roles are operationally
// independent. No two of INTENT / key / RESULT / anchor may share a key
// identity, device, or host, and no single role may silently cover two roles.
//
// This is a pure, fail-closed validator. It performs no I/O.
const ROLES = ["INTENT", "KEY", "RESULT", "ANCHOR"];

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function normalizeRole(value) {
  if (typeof value === "string") return value.trim().toUpperCase();
  if (value && typeof value === "object") {
    return String(value.role ?? value.name ?? value.id ?? "").trim().toUpperCase();
  }
  return "";
}

function identityOf(entry) {
  if (!entry || typeof entry !== "object") fail("AUTHORITY_SEPARATION_INVALID");
  const key = entry.key ?? entry.keyId ?? entry.publicKey ?? entry.authorityKeyId ?? entry.identity ?? entry.keyIdentity;
  const device = entry.device ?? entry.deviceId;
  const host = entry.host ?? entry.hostname ?? entry.endpoint ?? entry.url ?? entry.location;
  return {
    key: key == null ? null : String(key),
    device: device == null ? null : String(device),
    host: host == null ? null : String(host),
  };
}

function collectRoles(input) {
  const roles = new Map();
  if (Array.isArray(input)) {
    for (const entry of input) {
      const role = normalizeRole(entry?.role ?? entry?.name ?? entry);
      if (!ROLES.includes(role)) fail("AUTHORITY_SEPARATION_ROLE_INVALID");
      if (roles.has(role)) fail("AUTHORITY_SEPARATION_DUPLICATE_ROLE");
      roles.set(role, entry);
    }
    return roles;
  }
  if (input && typeof input === "object") {
    const mapping = {
      INTENT: ["INTENT", "intent"],
      KEY: ["KEY", "key", "keyProvider", "provider"],
      RESULT: ["RESULT", "result"],
      ANCHOR: ["ANCHOR", "anchor", "monotonicAnchor"],
    };
    for (const [role, keys] of Object.entries(mapping)) {
      for (const key of keys) {
        if (Object.prototype.hasOwnProperty.call(input, key) && input[key] != null) {
          if (roles.has(role)) fail("AUTHORITY_SEPARATION_DUPLICATE_ROLE");
          roles.set(role, input[key]);
          break;
        }
      }
    }
    if (Array.isArray(input.authorities)) {
      const nested = collectRoles(input.authorities);
      for (const [r, v] of nested) {
        if (!roles.has(r)) roles.set(r, v);
      }
    }
    return roles;
  }
  fail("AUTHORITY_SEPARATION_INVALID");
}

export function validateAuthoritySeparation(input) {
  const roles = collectRoles(input);
  for (const role of ROLES) {
    if (!roles.has(role)) fail("AUTHORITY_SEPARATION_ROLE_MISSING");
  }
  const keys = new Set();
  const devices = new Set();
  const hosts = new Set();
  for (const role of ROLES) {
    const id = identityOf(roles.get(role));
    if (id.key) {
      if (keys.has(id.key)) fail("AUTHORITY_SEPARATION_SHARED_KEY");
      keys.add(id.key);
    }
    if (id.device) {
      if (devices.has(id.device)) fail("AUTHORITY_SEPARATION_SHARED_DEVICE");
      devices.add(id.device);
    }
    if (id.host) {
      if (hosts.has(id.host)) fail("AUTHORITY_SEPARATION_SHARED_HOST");
      hosts.add(id.host);
    }
  }
  return Object.freeze({ ok: true, roles: Object.freeze([...ROLES]) });
}

export function checkAuthorityIndependence(input) {
  return validateAuthoritySeparation(input);
}

export function assertAuthoritySeparation(input) {
  return validateAuthoritySeparation(input);
}

export const validateAuthorityIndependence = validateAuthoritySeparation;
export const verifyAuthoritySeparation = validateAuthoritySeparation;
export const ensureAuthoritySeparation = validateAuthoritySeparation;

export default validateAuthoritySeparation;
