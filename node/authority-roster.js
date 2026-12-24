// Operational authority roster for a SmartNode Network node.
//
// A production node depends on four independent authorities:
//   CONSENSUS (Witness/consensus), NETWORK (P2P), WALLET (signing), TREASURY (governance).
// No two authorities may share a key identity, device, or host, and no authority may be
// missing. This module is a pure, fail-closed validator: it performs no I/O.

export const AUTHORITIES = Object.freeze([
  "CONSENSUS",
  "NETWORK",
  "WALLET",
  "TREASURY",
]);

const ROLES = AUTHORITIES;

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function normalizeRole(value) {
  if (typeof value === "string") return value.trim().toUpperCase();
  if (value && typeof value === "object") {
    return String(value.role ?? value.name ?? value.id ?? value.authority ?? "").trim().toUpperCase();
  }
  return "";
}

function identityOf(entry) {
  if (!entry || typeof entry !== "object") fail("AUTHORITY_ROSTER_INVALID");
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
      const role = normalizeRole(entry?.role ?? entry?.name ?? entry?.authority ?? entry);
      if (!role) fail("AUTHORITY_ROSTER_INVALID");
      if (roles.has(role)) fail("AUTHORITY_ROSTER_DUPLICATE_AUTHORITY");
      roles.set(role, entry);
    }
    return roles;
  }
  if (input && typeof input === "object") {
    if (Array.isArray(input.authorities) || Array.isArray(input.roster)) {
      return collectRoles(input.authorities ?? input.roster);
    }
    for (const [key, value] of Object.entries(input)) {
      if (value == null) continue;
      const role = normalizeRole(key);
      if (!role) continue;
      if (roles.has(role)) fail("AUTHORITY_ROSTER_DUPLICATE_AUTHORITY");
      roles.set(role, value);
    }
    if (roles.size === 0) fail("AUTHORITY_ROSTER_INVALID");
    return roles;
  }
  fail("AUTHORITY_ROSTER_INVALID");
}

export function validateRoster(input) {
  const roles = collectRoles(input);
  if (roles.size < AUTHORITIES.length) fail("AUTHORITY_ROSTER_AUTHORITY_MISSING");
  const keys = new Set();
  const devices = new Set();
  const hosts = new Set();
  for (const role of roles.keys()) {
    const id = identityOf(roles.get(role));
    if (id.key) {
      if (keys.has(id.key)) fail("AUTHORITY_ROSTER_SHARED_KEY");
      keys.add(id.key);
    }
    if (id.device) {
      if (devices.has(id.device)) fail("AUTHORITY_ROSTER_SHARED_DEVICE");
      devices.add(id.device);
    }
    if (id.host) {
      if (hosts.has(id.host)) fail("AUTHORITY_ROSTER_SHARED_HOST");
      hosts.add(id.host);
    }
  }
  const entries = {};
  for (const [role, entry] of roles) entries[role] = entry;
  return Object.freeze({
    ok: true,
    authorities: Object.freeze([...roles.keys()]),
    entries: Object.freeze(entries),
  });
}

export function rosterEntries(input) {
  const roles = collectRoles(input);
  const out = {};
  for (const [role, entry] of roles) out[role] = entry;
  return Object.freeze(out);
}

export function authorityKey(input, role) {
  const r = String(role ?? "").trim().toUpperCase();
  const entries = rosterEntries(input);
  const entry = entries[r];
  if (!entry || typeof entry !== "object") return null;
  const key = entry.key ?? entry.keyId ?? entry.publicKey ?? entry.authorityKeyId ?? entry.identity ?? entry.keyIdentity;
  return key == null ? null : String(key);
}

export const validateAuthorityRoster = validateRoster;
export const checkRoster = validateRoster;
export const assertRoster = validateRoster;

export default validateRoster;
