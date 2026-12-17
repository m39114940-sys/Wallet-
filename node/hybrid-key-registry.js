// Isolated, pure authorization check for hybrid validator key pairs.
// Implements the "Consensus verification order" steps 3-4 and 7 of
// docs/security/hybrid-validator-key-registry-proposal.md over a registry snapshot
// that the caller supplies. It does NOT:
//   - derive key identifiers from public-key bytes (the framing is an open decision);
//   - verify proof of possession or signatures (see hybrid-signature-verifier.js);
//   - read finalized consensus state, or check the anti-equivocation journal.
// It is not imported by consensus, node, wallet, or network runtime code.
// Every failure throws a coded error: missing, ambiguous, malformed, or inconsistent
// registry state is never resolved by guessing or by falling back to another epoch.

export const REGISTRY_ENTRY_VERSION = 1;
export const REGISTRY_KEY_STATUSES = Object.freeze(["pending", "active", "retired", "revoked"]);

const HEX64 = /^[0-9a-f]{64}$/;
const MAX_ID_CHARS = 128;
const ENTRY_KEYS = Object.freeze([
  "chainId",
  "validatorId",
  "keyEpoch",
  "ed25519KeyId",
  "mldsa65KeyId",
  "activationHeight",
  "retirementHeight",
  "status",
  "registryVersion",
]);
const QUERY_KEYS = Object.freeze([
  "entries",
  "chainId",
  "validatorId",
  "height",
  "keyEpoch",
  "ed25519KeyId",
  "mldsa65KeyId",
]);

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function exactKeys(value, expected) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Reflect.ownKeys(value);
  if (keys.length !== expected.length || keys.some((key) => typeof key !== "string")) return false;
  const allowed = new Set(expected);
  return keys.every((key) => allowed.has(key));
}

function isUint(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function isId(value) {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_ID_CHARS &&
    value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value);
}

function isKeyId(value) {
  return typeof value === "string" && HEX64.test(value);
}

// Validates one registry entry strictly. Returns a frozen copy.
export function validateRegistryEntry(entry) {
  if (!exactKeys(entry, ENTRY_KEYS)) fail("REGISTRY_ENTRY_INVALID");
  if (!isId(entry.chainId) || !isId(entry.validatorId)) fail("REGISTRY_ENTRY_INVALID");
  if (!isUint(entry.keyEpoch) || !isUint(entry.activationHeight)) fail("REGISTRY_ENTRY_INVALID");
  if (!isKeyId(entry.ed25519KeyId) || !isKeyId(entry.mldsa65KeyId)) fail("REGISTRY_ENTRY_INVALID");
  if (entry.retirementHeight !== null &&
      (!isUint(entry.retirementHeight) || entry.retirementHeight <= entry.activationHeight)) {
    fail("REGISTRY_ENTRY_INVALID");
  }
  if (!REGISTRY_KEY_STATUSES.includes(entry.status)) fail("REGISTRY_ENTRY_INVALID");
  if (entry.registryVersion !== REGISTRY_ENTRY_VERSION) fail("REGISTRY_ENTRY_VERSION_UNSUPPORTED");
  return Object.freeze({ ...entry });
}

// Decides whether one key pair may authorize a vote at `height` for `validatorId` on `chainId`.
// Returns the single matching, validated entry, or throws a coded error.
export function authorizeHybridKeyPair(query) {
  if (!exactKeys(query, QUERY_KEYS)) fail("REGISTRY_QUERY_INVALID");
  if (!Array.isArray(query.entries)) fail("REGISTRY_QUERY_INVALID");
  if (!isId(query.chainId) || !isId(query.validatorId)) fail("REGISTRY_QUERY_INVALID");
  if (!isUint(query.height) || !isUint(query.keyEpoch)) fail("REGISTRY_QUERY_INVALID");
  if (!isKeyId(query.ed25519KeyId) || !isKeyId(query.mldsa65KeyId)) fail("REGISTRY_QUERY_INVALID");

  // A malformed entry anywhere in the snapshot means the registry state is untrusted.
  let entries;
  try {
    entries = query.entries.map(validateRegistryEntry);
  } catch {
    fail("REGISTRY_STATE_INVALID");
  }

  const sameValidator = entries.filter(
    (entry) => entry.chainId === query.chainId && entry.validatorId === query.validatorId,
  );
  const sameEpoch = sameValidator.filter((entry) => entry.keyEpoch === query.keyEpoch);

  if (sameEpoch.length > 1) fail("REGISTRY_AMBIGUOUS");

  // The envelope's two key identifiers must come from one and the same entry.
  // An Ed25519 key from one epoch paired with an ML-DSA-65 key from another is rejected.
  const match = sameEpoch[0];
  if (!match ||
      match.ed25519KeyId !== query.ed25519KeyId ||
      match.mldsa65KeyId !== query.mldsa65KeyId) {
    fail("REGISTRY_KEY_NOT_AUTHORIZED");
  }

  if (match.status === "pending") fail("REGISTRY_KEY_PENDING");
  if (match.status === "revoked") fail("REGISTRY_KEY_REVOKED");

  // Active and retired entries are valid only inside [activationHeight, retirementHeight).
  const started = query.height >= match.activationHeight;
  const notEnded = match.retirementHeight === null || query.height < match.retirementHeight;
  if (!started || !notEnded) fail("REGISTRY_KEY_OUTSIDE_VALIDITY");

  return match;
}
