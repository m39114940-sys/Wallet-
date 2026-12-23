// Testnet configuration. Separate from production. No real money, no mainnet genesis.
// Fail-closed validation on startup.

export class TestnetConfigError extends Error {
  constructor(code, message) { super(message); this.name = "TestnetConfigError"; this.code = code; }
}
const fail = (code, message) => { throw new TestnetConfigError(code, message); };

export const TESTNET_CHAIN_ID = "snn-testnet-1";
export const PRODUCTION_MARKERS = ["mainnet", "production", "mainnet-genesis", "real-money"];

export function validateTestnetConfig(cfg) {
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) fail("TESTNET_CONFIG_INVALID", "Config must be an object.");
  if (typeof cfg.chainId !== "string" || cfg.chainId.length === 0) fail("TESTNET_CHAIN_ID_MISSING", "chainId required.");
  if (!cfg.chainId.startsWith("snn-testnet")) fail("TESTNET_CHAIN_ID_INVALID", "chainId must be testnet.");
  if (cfg.environment === "production" || cfg.environment === "mainnet") fail("TESTNET_PROD_REJECTED", "Production environment rejected in testnet config.");
  if (cfg.genesis && typeof cfg.genesis === "string") {
    for (const m of PRODUCTION_MARKERS) {
      if (cfg.genesis.toLowerCase().includes(m)) fail("TESTNET_GENESIS_PROD", "Production genesis marker detected.");
    }
  }
  if (cfg.realMoney === true) fail("TESTNET_REAL_MONEY_REJECTED", "Real money not allowed in testnet.");
  if (cfg.activationLevel !== undefined) {
    if (!Number.isInteger(cfg.activationLevel) || cfg.activationLevel < 0 || cfg.activationLevel > 3) {
      fail("TESTNET_ACTIVATION_INVALID", "activationLevel must be 0..3.");
    }
  }
  // required booleans
  if (cfg.features && typeof cfg.features === "object") {
    for (const [k, v] of Object.entries(cfg.features)) {
      if (typeof v !== "boolean") fail("TESTNET_FEATURE_INVALID", `Feature ${k} must be boolean.`);
    }
  }
  return Object.freeze({ ...cfg, validated: true, validatedAt: Date.now() });
}

export function isProductionConfig(cfg) {
  if (!cfg || typeof cfg !== "object") return false;
  if (cfg.environment === "production" || cfg.environment === "mainnet") return true;
  if (cfg.chainId && !String(cfg.chainId).startsWith("snn-testnet")) return true;
  if (cfg.realMoney === true) return true;
  return false;
}
