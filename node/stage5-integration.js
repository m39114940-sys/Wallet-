// Stage 5: integration wiring for consensus finality + slashing + economics.
// Feature flags are OFF by default (fail-closed). Opt-in per feature for testing.
// No network activation, no real money, no Genesis changes.

import { FinalityTracker } from "./consensus-finality.js";
import { SlashingLedger, SLASH_REASONS } from "./slashing-ledger.js";
import { RewardDistributor, AtomicTransferLedger } from "./economic-rewards.js";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export class Stage5IntegrationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "Stage5IntegrationError";
    this.code = code;
  }
}
const fail = (code, message) => { throw new Stage5IntegrationError(code, message); };

export const DEFAULT_FEATURE_FLAGS = Object.freeze({
  consensusFinality: false,
  slashing: false,
  economics: false,
  atomicTransfers: false,
});

const isBool = (v) => typeof v === "boolean";

export class ConsensusEconomicsIntegration {
  constructor({ enabled = false, featureFlags = {}, dataDir = null, finalityConfig = {}, rewardConfig = {} } = {}) {
    if (!isBool(enabled)) fail("INTEGRATION_CONFIG_INVALID", "enabled must be boolean.");
    this.enabled = enabled;
    this.featureFlags = { ...DEFAULT_FEATURE_FLAGS, ...featureFlags };
    for (const [k, v] of Object.entries(this.featureFlags)) {
      if (!isBool(v)) fail("INTEGRATION_CONFIG_INVALID", `feature flag ${k} must be boolean.`);
    }
    this.dataDir = dataDir;
    if (dataDir && !existsSync(dataDir)) {
      // Defer directory creation to the caller; do not create during construction.
      // (ChainNode creates it via its storage lock; standalone tests use mkdtemp.)
    }
    const fp = (name) => (dataDir ? join(dataDir, name) : null);
    this.finality = new FinalityTracker({ ...finalityConfig, filePath: null });
    this.slashing = new SlashingLedger({ filePath: null });
    this.rewards = new RewardDistributor(rewardConfig);
    this.transfers = new AtomicTransferLedger({ filePath: null });
    this.finality.filePath = fp("finality.json");
    this.slashing.filePath = fp("slashing.json");
    this.transfers.filePath = fp("transfers.json");
    try { if (this.finality.filePath && existsSync(this.finality.filePath)) this.finality.load(); } catch { /* recoverable */ }
    try { if (this.slashing.filePath && existsSync(this.slashing.filePath)) this.slashing.load(); } catch { /* recoverable */ }
    try { if (this.transfers.filePath && existsSync(this.transfers.filePath)) this.transfers.load(); } catch { /* recoverable */ }
    this.audit = [];
  }

  featureOn(name) {
    if (!this.enabled) return false;
    return !!this.featureFlags[name];
  }

  _audit(action, detail) {
    this.audit.push(Object.freeze({ action, detail, at: Date.now() }));
    if (this.audit.length > 10000) this.audit.splice(0, this.audit.length - 10000);
  }

  processBlock(block) {
    const out = { finality: null, rewards: null, skipped: [] };
    if (this.featureOn("consensusFinality")) {
      try {
        out.finality = this.finality.recordCommitment(block);
        this._audit("finality.commit", { height: block.height });
      } catch (e) {
        out.finality = { error: e.code || e.message };
        this._audit("finality.error", { code: e.code });
      }
    } else {
      out.skipped.push("consensusFinality");
    }
    return out;
  }

  // Production entry point for owner-authorized checkpoints / consensus changes.
  // Finality is never recorded without a valid owner quorum (2-of-3 or higher).
  async recordOwnerCheckpoint(block, ownerAuthorization = {}) {
    if (!this.featureOn("consensusFinality")) {
      const err = new Stage5IntegrationError("CONSENSUS_FINALITY_DISABLED", "consensus finality feature is disabled.");
      this._audit("finality.skipped", { reason: "disabled" });
      throw err;
    }
    const auth = ownerAuthorization && typeof ownerAuthorization === "object" ? ownerAuthorization : {};
    if (!Array.isArray(auth.ownerSignatures) || !auth.ownerRegistry) {
      const err = new Stage5IntegrationError("OWNER_AUTHORIZATION_MISSING", "Owner signatures and registry are required.");
      this._audit("finality.error", { code: err.code });
      throw err;
    }
    try {
      const entry = await this.finality.recordOwnerAuthorizedCommitment({
        ...block,
        ownerOperationType: auth.ownerOperationType ?? "CHECKPOINT",
        ownerChainId: auth.ownerChainId ?? block.chainId,
        ownerSignatures: auth.ownerSignatures,
        ownerRegistry: auth.ownerRegistry,
        ownerReplayGuard: auth.ownerReplayGuard,
        ownerThreshold: auth.ownerThreshold,
      });
      this._audit("finality.owner_commit", { height: block.height });
      return entry;
    } catch (e) {
      this._audit("finality.error", { code: e.code || e.message });
      throw e;
    }
  }

  applySlash(stakes, evidence) {
    if (!this.featureOn("slashing")) return { skipped: true, stakes: new Map(stakes) };
    const r = this.slashing.applySlash(stakes, evidence);
    this._audit("slashing.apply", { validator: evidence.validator });
    return r;
  }

  distributeRewards(total, recipients) {
    if (!this.featureOn("economics")) return { skipped: true, result: null };
    const r = this.rewards.distribute(total, recipients);
    this._audit("rewards.distribute", { total: total.toString(), n: recipients.length });
    return { skipped: false, result: r };
  }

  transfer(params) {
    if (!this.featureOn("atomicTransfers")) return { skipped: true };
    const r = this.transfers.transfer(params);
    this._audit("transfer", { key: params.idempotencyKey });
    return { skipped: false, result: r };
  }

  recover() {
    const safe = (fn) => { try { return fn(); } catch (e) { return { recovered: false, error: e.code || e.message }; } };
    const res = {
      finality: safe(() => this.finality.recover()),
      slashing: safe(() => this.slashing.recover()),
      transfers: safe(() => this.transfers.recover()),
    };
    this._audit("recover", res);
    return res;
  }

  snapshot() {
    return Object.freeze({
      enabled: this.enabled,
      featureFlags: { ...this.featureFlags },
      finality: this.finality.finalizedTip(),
      slashingRecords: this.slashing.stats().records,
      slashed: this.slashing.stats().slashed,
      accounts: this.transfers.stats().accounts,
      transfers: this.transfers.stats().transfers,
      auditSize: this.audit.length,
    });
  }
}

export { SLASH_REASONS };
