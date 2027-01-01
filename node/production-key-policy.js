// Production key policy (B125, 1.0.0-rc1).
//
// A validator signer in production must keep its consensus key inside an HSM.
// This module turns that rule into code: it refuses to build a software key
// provider in production mode, refuses an unhealthy HSM, and wraps whatever
// provider it does hand out so that a signing failure is reported as a failure.
// There is no fallback path. If the HSM is gone, signing stops.
//
// Modes:
//   development  local seeds, files and external processes are allowed.
//   testnet      same providers, still no fallback inside a sign call.
//   production   pkcs11 (HSM) only, health-checked at construction.
//
// See docs/operations/hsm-pkcs11-runbook.md and docs/AUDIT-2026-12-31-b125.md.
import { createKeyProvider } from "./key-provider.js";

export const KEY_POLICY_MODE_DEVELOPMENT = "development";
export const KEY_POLICY_MODE_TESTNET = "testnet";
export const KEY_POLICY_MODE_PRODUCTION = "production";

export const KEY_POLICY_MODES = Object.freeze([
  KEY_POLICY_MODE_DEVELOPMENT,
  KEY_POLICY_MODE_TESTNET,
  KEY_POLICY_MODE_PRODUCTION,
]);

const HSM_PROVIDER_TYPES = new Set(["pkcs11", "pkcs#11", "hsm"]);

export class ProductionKeyPolicyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ProductionKeyPolicyError";
    this.code = code;
  }
}

export function normalizeKeyPolicyMode(mode) {
  if (mode === undefined || mode === null || mode === "") return KEY_POLICY_MODE_DEVELOPMENT;
  if (typeof mode !== "string" || !KEY_POLICY_MODES.includes(mode)) {
    throw new ProductionKeyPolicyError(
      "KEY_POLICY_MODE_INVALID",
      `key policy mode must be one of ${KEY_POLICY_MODES.join(", ")}`,
    );
  }
  return mode;
}

export function providerType(provider) {
  if (!provider || typeof provider !== "object") return null;
  const type = typeof provider.type === "string" ? provider.type : provider.kind;
  return typeof type === "string" && type.length > 0 ? type.toLowerCase() : null;
}

export function isHsmProvider(provider) {
  return HSM_PROVIDER_TYPES.has(providerType(provider));
}

// A signing failure must never be papered over by a second provider. This class
// delegates to the real provider and rethrows every failure with a stable code.
export class FailClosedKeyProvider {
  constructor(provider, { mode = KEY_POLICY_MODE_PRODUCTION } = {}) {
    if (!provider || typeof provider !== "object" || typeof provider.sign !== "function") {
      throw new ProductionKeyPolicyError("BAD_PROVIDER", "key provider must expose sign()");
    }
    this.provider = provider;
    this.mode = mode;
    this.signAttempts = 0;
    this.signFailures = 0;
  }

  get type() {
    return providerType(this.provider);
  }

  get publicKey() {
    return this.provider.publicKey;
  }

  async sign(data) {
    this.signAttempts += 1;
    try {
      return await this.provider.sign(data);
    } catch (err) {
      this.signFailures += 1;
      const code = typeof err?.code === "string" && err.code.length > 0 ? err.code : "HSM_SIGN_FAILED";
      const wrapped = new ProductionKeyPolicyError(
        code,
        `key provider signing failed (${code}): ${err?.message ?? String(err)}`,
      );
      wrapped.cause = err;
      throw wrapped;
    }
  }

  health() {
    try {
      const health = typeof this.provider.health === "function" ? this.provider.health() : null;
      if (!health || typeof health !== "object") {
        return { ok: false, detail: "key provider reported no health", code: "HSM_UNHEALTHY" };
      }
      return health;
    } catch (err) {
      return { ok: false, detail: `key provider health failed: ${err?.message ?? String(err)}`, code: "HSM_UNHEALTHY" };
    }
  }

  close() {
    if (typeof this.provider.close === "function") this.provider.close();
  }

  stats() {
    return { mode: this.mode, type: this.type, signAttempts: this.signAttempts, signFailures: this.signFailures };
  }
}

// Throws unless the provider is a healthy HSM in production mode. Returns the
// mode so callers can log it without repeating the normalisation.
export function assertProductionKeyProvider(provider, options = {}) {
  const mode = normalizeKeyPolicyMode(options.mode ?? KEY_POLICY_MODE_PRODUCTION);
  if (mode !== KEY_POLICY_MODE_PRODUCTION) return { mode, enforced: false };
  if (options.allowSoftwareKeys === true) {
    throw new ProductionKeyPolicyError(
      "HSM_SOFTWARE_FALLBACK_FORBIDDEN",
      "software key fallback is not allowed in production mode",
    );
  }
  if (!provider || typeof provider !== "object") {
    throw new ProductionKeyPolicyError("HSM_REQUIRED", "production signing requires an HSM key provider");
  }
  if (!isHsmProvider(provider)) {
    throw new ProductionKeyPolicyError(
      "HSM_REQUIRED",
      `production signing requires a pkcs11 HSM key provider (got ${providerType(provider) ?? "unknown"})`,
    );
  }
  if (typeof provider.sign !== "function") {
    throw new ProductionKeyPolicyError("HSM_REQUIRED", "HSM key provider must expose sign()");
  }
  if (typeof provider.publicKey !== "string" || !/^[0-9a-fA-F]{64}$/.test(provider.publicKey)) {
    throw new ProductionKeyPolicyError("HSM_UNHEALTHY", "HSM key provider has no usable public key");
  }
  let health;
  try {
    health = typeof provider.health === "function" ? provider.health() : null;
  } catch (err) {
    throw new ProductionKeyPolicyError("HSM_UNHEALTHY", `HSM health check threw: ${err?.message ?? String(err)}`);
  }
  if (!health || health.ok !== true) {
    throw new ProductionKeyPolicyError("HSM_UNHEALTHY", `HSM is not ready: ${health?.detail ?? "no health detail"}`);
  }
  return { mode, enforced: true };
}

// Wrap any provider so signing never falls back. The policy check runs first in
// production, so this can only succeed with a healthy HSM there.
export function enforceKeyProvider(provider, options = {}) {
  const { mode } = assertProductionKeyProvider(provider, options);
  return new FailClosedKeyProvider(provider, { mode });
}

// Build a provider from its type and config under the policy. In production the
// type is checked before construction, so a seed never even gets read.
export function createEnforcedKeyProvider(type, config = {}, options = {}) {
  const mode = normalizeKeyPolicyMode(options.mode);
  const normalizedType = typeof type === "string" ? type.toLowerCase() : "";
  if (mode === KEY_POLICY_MODE_PRODUCTION && !HSM_PROVIDER_TYPES.has(normalizedType)) {
    throw new ProductionKeyPolicyError(
      "HSM_REQUIRED",
      `production signing requires a pkcs11 HSM key provider (got ${normalizedType || "unknown"})`,
    );
  }
  let provider;
  try {
    provider = createKeyProvider(type, config);
  } catch (err) {
    if (mode === KEY_POLICY_MODE_PRODUCTION) {
      const wrapped = new ProductionKeyPolicyError(
        "HSM_UNAVAILABLE",
        `HSM key provider could not be opened: ${err?.message ?? String(err)}`,
      );
      wrapped.cause = err;
      throw wrapped;
    }
    throw err;
  }
  return enforceKeyProvider(provider, { mode, allowSoftwareKeys: options.allowSoftwareKeys });
}

export default {
  KEY_POLICY_MODES,
  ProductionKeyPolicyError,
  FailClosedKeyProvider,
  normalizeKeyPolicyMode,
  providerType,
  isHsmProvider,
  assertProductionKeyProvider,
  enforceKeyProvider,
  createEnforcedKeyProvider,
};
