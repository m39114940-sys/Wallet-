// Validator registry / Sybil-protection policy layer.
//
// This module is intentionally opt-in. The current fixed validator set and the
// per-identity cap in chain/weights.js remain unchanged. The registry adds a
// policy layer on top: validator identities are grouped under one operator, an
// identity must be part of the genesis validator set at the activation height,
// and one operator's combined weight is checked against an operator limit.
// Ambiguous or unregistered identities fail closed.

function fail(code, message = code) {
  const error = new TypeError(message);
  error.code = code;
  throw error;
}

function isPlainObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function isValidatorRegistryEnabled(config) {
  if (config === true) return true;
  if (config === false || config === null || config === undefined) return false;
  if (!isPlainObject(config)) return false;
  if (typeof config.enabled === "boolean") return config.enabled;
  if (isPlainObject(config.validatorRegistry)) return isValidatorRegistryEnabled(config.validatorRegistry);
  if (isPlainObject(config.consensus)) return isValidatorRegistryEnabled(config.consensus);
  return false;
}

export function validatorRegistryEnabled(config) {
  return isValidatorRegistryEnabled(config);
}

export function normalizeValidatorRegistryConfig(config = {}) {
  if (config === null || config === undefined) config = {};
  if (!isPlainObject(config)) fail("VALIDATOR_REGISTRY_CONFIG_INVALID");
  if (Object.hasOwn(config, "enabled") && typeof config.enabled !== "boolean") fail("VALIDATOR_REGISTRY_CONFIG_INVALID");
  if (isPlainObject(config.validatorRegistry) && Object.hasOwn(config.validatorRegistry, "enabled") && typeof config.validatorRegistry.enabled !== "boolean") fail("VALIDATOR_REGISTRY_CONFIG_INVALID");
  if (isPlainObject(config.consensus) && Object.hasOwn(config.consensus, "enabled") && typeof config.consensus.enabled !== "boolean") fail("VALIDATOR_REGISTRY_CONFIG_INVALID");
  const enabled = isValidatorRegistryEnabled(config);
  return Object.freeze({ enabled });
}

function normalizeIdentity(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) fail("IDENTITY_INVALID");
  return value;
}

function normalizeOperator(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) fail("OPERATOR_KEY_INVALID");
  return value;
}

function normalizeHeight(value) {
  if (value === undefined || value === null) return 0;
  if (!Number.isInteger(value) || value < 0) fail("ACTIVATION_HEIGHT_INVALID");
  return value;
}

export function createValidatorRegistry(options = {}) {
  if (options === null || options === undefined) options = {};
  if (!isPlainObject(options)) fail("VALIDATOR_REGISTRY_INVALID");
  const genesisValidators = Array.isArray(options.genesisValidators)
    ? options.genesisValidators
    : (Array.isArray(options.validators) ? options.validators : []);
  const activationHeight = normalizeHeight(options.activationHeight ?? options.activation);
  const members = new Set();
  for (const identity of genesisValidators) {
    members.add(normalizeIdentity(identity));
  }
  return {
    members,
    genesisMembers: members,
    operators: new Map(),
    identities: new Map(),
    activationHeight,
  };
}

export function createRegistry(options) {
  return createValidatorRegistry(options);
}

export function isMember(registry, identity, height) {
  if (!registry || !(registry.members instanceof Set) || !(registry.identities instanceof Map)) {
    fail("VALIDATOR_REGISTRY_INVALID");
  }
  let normalized;
  try {
    normalized = normalizeIdentity(identity);
  } catch {
    return false;
  }
  const h = height === undefined || height === null ? registry.activationHeight : normalizeHeight(height);
  if (h < registry.activationHeight) return false;
  return registry.members.has(normalized);
}

export function isValidatorMember(registry, identity, height) {
  return isMember(registry, identity, height);
}

export function memberAtActivation(registry, identity) {
  return isMember(registry, identity, registry.activationHeight);
}

export function registerOperatorIdentity(registry, { operatorKey, identity } = {}) {
  if (!registry || !(registry.members instanceof Set) || !(registry.identities instanceof Map) || !(registry.operators instanceof Map)) {
    fail("VALIDATOR_REGISTRY_INVALID");
  }
  const op = normalizeOperator(operatorKey);
  const id = normalizeIdentity(identity);
  if (!registry.members.has(id)) fail("IDENTITY_NOT_IN_GENESIS_SET");
  const previous = registry.identities.get(id);
  if (previous !== undefined && previous !== op) fail("IDENTITY_OPERATOR_AMBIGUOUS");
  registry.identities.set(id, op);
  if (!registry.operators.has(op)) registry.operators.set(op, new Set());
  registry.operators.get(op).add(id);
  return registry;
}

export function registerIdentity(registry, args) {
  return registerOperatorIdentity(registry, args);
}

export function registerOperator(registry, args) {
  return registerOperatorIdentity(registry, args);
}

export function operatorFor(registry, identity) {
  if (!registry || !(registry.identities instanceof Map)) fail("VALIDATOR_REGISTRY_INVALID");
  const id = normalizeIdentity(identity);
  const op = registry.identities.get(id);
  if (op === undefined) fail("IDENTITY_UNREGISTERED");
  return op;
}

export function operatorIdentities(registry, operatorKey) {
  if (!registry || !(registry.operators instanceof Map)) fail("VALIDATOR_REGISTRY_INVALID");
  const op = normalizeOperator(operatorKey);
  const set = registry.operators.get(op);
  if (!set) fail("OPERATOR_UNKNOWN");
  return [...set];
}

export function operatorStakeTotal(registry, stakes, operatorKey) {
  if (!(stakes instanceof Map)) fail("STAKES_INVALID");
  const identities = operatorIdentities(registry, operatorKey);
  let total = 0;
  for (const identity of identities) {
    const stake = stakes.get(identity);
    if (stake === undefined) continue;
    if (typeof stake !== "number" || !Number.isFinite(stake) || stake < 0) fail("STAKE_INVALID");
    total += stake;
  }
  return total;
}

export function enforceOperatorCap(stakes, registry, options = {}) {
  if (!(stakes instanceof Map)) fail("STAKES_INVALID");
  if (!registry || !(registry.members instanceof Set) || !(registry.identities instanceof Map) || !(registry.operators instanceof Map)) {
    fail("VALIDATOR_REGISTRY_INVALID");
  }
  const maxOperatorShare = Number.isFinite(options?.maxOperatorShare)
    ? options.maxOperatorShare
    : (Number.isFinite(options?.maxOperatorStakeShare) ? options.maxOperatorStakeShare : 0.1);
  if (!(maxOperatorShare > 0 && maxOperatorShare <= 1)) fail("OPERATOR_SHARE_INVALID");

  // Fail closed on unregistered or non-member identities.
  for (const identity of stakes.keys()) {
    if (!registry.members.has(identity)) fail("IDENTITY_NOT_IN_GENESIS_SET");
    if (!registry.identities.has(identity)) fail("IDENTITY_UNREGISTERED");
  }
  // Fail closed on ambiguous registrations.
  for (const [identity, operatorKey] of registry.identities) {
    if (typeof operatorKey !== "string" || operatorKey.length === 0) fail("OPERATOR_KEY_INVALID");
  }

  const total = [...stakes.values()].reduce((a, b) => a + b, 0);
  if (!(total > 0)) fail("TOTAL_STAKE_INVALID");

  const violations = [];
  for (const operatorKey of registry.operators.keys()) {
    const operatorTotal = operatorStakeTotal(registry, stakes, operatorKey);
    if (operatorTotal / total > maxOperatorShare + 1e-12) {
      violations.push({ operatorKey, operatorTotal, share: operatorTotal / total, limit: maxOperatorShare });
    }
  }
  if (violations.length > 0) {
    const error = new Error("OPERATOR_STAKE_CAP_EXCEEDED");
    error.code = "OPERATOR_STAKE_CAP_EXCEEDED";
    error.violations = violations;
    throw error;
  }
  return { ok: true, total, maxOperatorShare, operators: registry.operators.size };
}

export function validateValidatorSet(input = {}) {
  const { stakes, config, registry, height, maxOperatorShare, options } = input;
  const enabled = isValidatorRegistryEnabled(config);
  if (!enabled) {
    return { ok: true, mode: "legacy", enabled: false };
  }
  if (!registry) fail("VALIDATOR_REGISTRY_REQUIRED");
  const s = stakes instanceof Map ? stakes : new Map(Object.entries(stakes || {}));
  // Membership check at activation height.
  for (const identity of s.keys()) {
    if (!isMember(registry, identity, height)) fail("IDENTITY_NOT_IN_GENESIS_SET");
  }
  return enforceOperatorCap(s, registry, { ...(options || {}), maxOperatorShare: maxOperatorShare ?? options?.maxOperatorShare });
}

export function acceptValidatorSet(input = {}) {
  return validateValidatorSet(input);
}

// Aliases for compatibility with different expected naming.
export const createValidatorRegistryPolicy = createValidatorRegistry;
export const registryForGenesis = createValidatorRegistry;
export const enforceValidatorRegistry = validateValidatorSet;
export const validateRegistry = validateValidatorSet;
