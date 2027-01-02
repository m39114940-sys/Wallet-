// Economic rewards and atomic value transfer. Distributes fees and issuance to validators and miners
// by weight, prevents double-spend via idempotency keys and balance checks, validates quantities
// (BigInt, bounds), and keeps a durable atomic ledger. Integrates with econ/rules.js concepts
// (fees, splits, issuance) without changing existing behavior. Fail-closed. No real money.

import { readFileSync, writeFileSync, existsSync, copyFileSync } from "node:fs";
import { dirname, basename, join } from "node:path";
import { atomicWrite } from "./wallet-storage.js";
import { splitByBps } from "../econ/fee-policy.js";

export class EconomicRewardsError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "EconomicRewardsError";
    this.code = code;
  }
}
const fail = (code, message) => { throw new EconomicRewardsError(code, message); };

const isUnits = (v) => typeof v === "bigint" && v >= 0n;
const isPositive = (v) => typeof v === "bigint" && v > 0n;

export const MAX_TRANSFER = 1_000_000_000_000_000n; // safety bound
export const MIN_TRANSFER = 1n;
// B124: one documented burn rate for fee splits where the caller does not name
// one. The genesis fee split still owns the live values; this is the protocol
// default and the value used by burnAmount().
export const DEFAULT_BURN_RATE_BPS = 500n; // 5% of 10,000 bps

export class RewardDistributor {
  constructor({ maxShareBps = 10000n, burnRateBps = DEFAULT_BURN_RATE_BPS } = {}) {
    if (typeof maxShareBps !== "bigint" || maxShareBps <= 0n || maxShareBps > 10000n) fail("REWARD_CONFIG_INVALID", "Invalid maxShareBps.");
    if (typeof burnRateBps !== "bigint" || burnRateBps < 0n || burnRateBps > 10000n) fail("REWARD_CONFIG_INVALID", "Invalid burnRateBps.");
    this.maxShareBps = maxShareBps;
    this.burnRateBps = burnRateBps;
  }

  // B124: burned part of an amount at the documented rate (floor division).
  burnAmount(amount) {
    if (!isUnits(amount)) fail("REWARD_AMOUNT_INVALID", "Amount must be non-negative bigint.");
    return (amount * this.burnRateBps) / 10000n;
  }

  // Distribute a total reward among recipients by weight. Remainder goes to the last recipient
  // so the sum exactly equals total. Fail-closed on invalid inputs.
  distribute(total, recipients) {
    if (!isUnits(total)) fail("REWARD_TOTAL_INVALID", "Total must be non-negative bigint.");
    if (!Array.isArray(recipients) || recipients.length === 0) fail("REWARD_RECIPIENTS_INVALID", "Recipients must be a non-empty array.");
    const weights = recipients.map((r) => {
      if (!r || typeof r !== "object") fail("REWARD_RECIPIENT_INVALID", "Invalid recipient.");
      if (typeof r.id !== "string" || r.id.length === 0) fail("REWARD_RECIPIENT_ID_INVALID", "Recipient id required.");
      if (!isUnits(r.weight) || r.weight === 0n) fail("REWARD_RECIPIENT_WEIGHT_INVALID", "Recipient weight must be positive bigint.");
      return r;
    });
    const totalWeight = weights.reduce((a, r) => a + r.weight, 0n);
    if (totalWeight === 0n) fail("REWARD_WEIGHT_ZERO", "Total weight must be positive.");
    // cap check: no recipient exceeds maxShareBps
    for (const r of weights) {
      const share = (r.weight * 10000n) / totalWeight;
      if (share > this.maxShareBps) fail("REWARD_SHARE_EXCEEDED", `Recipient ${r.id} exceeds max share.`);
    }
    const out = [];
    let allocated = 0n;
    for (let i = 0; i < weights.length; i++) {
      const r = weights[i];
      let amount;
      if (i === weights.length - 1) {
        amount = total - allocated;
      } else {
        amount = (total * r.weight) / totalWeight;
        allocated += amount;
      }
      if (amount < 0n) fail("REWARD_AMOUNT_NEGATIVE", "Negative reward amount.");
      out.push(Object.freeze({ id: r.id, amount }));
    }
    // conservation check
    const sum = out.reduce((a, r) => a + r.amount, 0n);
    if (sum !== total) fail("REWARD_CONSERVATION_FAILED", "Reward distribution does not conserve total.");
    return Object.freeze(out);
  }

  // Split fees into validator/miner/treasury/burn buckets using basis points.
  splitFee(fee, splitBps) {
    if (!isUnits(fee)) fail("REWARD_FEE_INVALID", "Fee must be non-negative bigint.");
    if (!splitBps || typeof splitBps !== "object") fail("REWARD_SPLIT_INVALID", "Split config required.");
    let { validators = 0n, miners = 0n, treasury = 0n } = splitBps;
    // B124: a split that names no burn bucket uses the documented rate, taken
    // out of the treasury bucket so the split still sums to 10,000 bps.
    let burn = splitBps.burn === undefined ? this.burnRateBps : splitBps.burn;
    if (splitBps.burn === undefined) {
      if (treasury < burn) fail("REWARD_SPLIT_BURN_UNFUNDED", "Treasury bucket cannot fund the default burn rate.");
      treasury -= burn;
    }
    for (const v of [validators, miners, treasury, burn]) {
      if (typeof v !== "bigint" || v < 0n || v > 10000n) fail("REWARD_SPLIT_BPS_INVALID", "Split bps must be 0..10000.");
    }
    if (validators + miners + treasury + burn !== 10000n) fail("REWARD_SPLIT_SUM_INVALID", "Split bps must sum to 10000.");
    // Single source of truth: econ/fee-policy.js owns the split arithmetic.
    // The rounding remainder goes to validators, matching splitBaseFee/splitApprovedFee.
    const split = splitByBps(fee, { validators, miners, treasury, burn }, "validators");
    return Object.freeze({ validators: split.validators, miners: split.miners, treasury: split.treasury, burn: split.burn });
  }
}

export class AtomicTransferLedger {
  constructor({ filePath = null } = {}) {
    this.filePath = filePath;
    this.balances = new Map();
    this.transfers = new Map(); // idempotency key -> transfer record
    this.history = [];
    if (filePath) this.load();
  }

  load() {
    if (!this.filePath || !existsSync(this.filePath)) return;
    let raw;
    try { raw = readFileSync(this.filePath, "utf8"); } catch { fail("TRANSFER_LEDGER_READ_FAILED", "Failed to read transfer ledger."); }
    let parsed;
    try { parsed = JSON.parse(raw); } catch { fail("TRANSFER_LEDGER_CORRUPT", "Transfer ledger corrupt."); }
    if (!parsed || typeof parsed !== "object") fail("TRANSFER_LEDGER_CORRUPT", "Invalid transfer ledger shape.");
    if (parsed.balances && typeof parsed.balances === "object") {
      for (const [k, v] of Object.entries(parsed.balances)) {
        if (typeof v === "string") this.balances.set(k, BigInt(v));
      }
    }
    if (Array.isArray(parsed.transfers)) {
      for (const t of parsed.transfers) {
        if (t && typeof t.id === "string") this.transfers.set(t.id, t);
      }
    }
    if (Array.isArray(parsed.history)) this.history = parsed.history;
  }

  _persist() {
    if (!this.filePath) return;
    const data = JSON.stringify({
      version: 1,
      balances: Object.fromEntries([...this.balances.entries()].map(([k, v]) => [k, v.toString()])),
      transfers: [...this.transfers.values()],
      history: this.history,
    });
    atomicWrite(this.filePath, data);
  }

  setBalance(account, amount) {
    if (typeof account !== "string" || account.length === 0) fail("TRANSFER_ACCOUNT_INVALID", "Invalid account.");
    if (!isUnits(amount)) fail("TRANSFER_AMOUNT_INVALID", "Amount must be non-negative bigint.");
    if (amount > MAX_TRANSFER) fail("TRANSFER_AMOUNT_TOO_LARGE", "Amount exceeds safety bound.");
    this.balances.set(account, amount);
    this._persist();
    return true;
  }

  balanceOf(account) {
    if (typeof account !== "string" || account.length === 0) fail("TRANSFER_ACCOUNT_INVALID", "Invalid account.");
    return this.balances.get(account) ?? 0n;
  }

  // Atomic transfer with idempotency key. Double-spend prevented by balance check.
  transfer({ from, to, amount, idempotencyKey }) {
    if (typeof from !== "string" || from.length === 0) fail("TRANSFER_FROM_INVALID", "Invalid from account.");
    if (typeof to !== "string" || to.length === 0) fail("TRANSFER_TO_INVALID", "Invalid to account.");
    if (from === to) fail("TRANSFER_SELF", "Cannot transfer to same account.");
    if (!isPositive(amount)) fail("TRANSFER_AMOUNT_INVALID", "Amount must be positive bigint.");
    if (amount > MAX_TRANSFER) fail("TRANSFER_AMOUNT_TOO_LARGE", "Amount exceeds safety bound.");
    if (typeof idempotencyKey !== "string" || idempotencyKey.length === 0) fail("TRANSFER_KEY_INVALID", "Idempotency key required.");
    // idempotency: replay returns original result only when the replayed
    // request matches the original transfer parameters. A mismatched reuse of
    // an idempotency key is rejected so a caller cannot claim a different
    // transfer succeeded under an already-processed key (no double pay).
    if (this.transfers.has(idempotencyKey)) {
      const prev = this.transfers.get(idempotencyKey);
      if (prev.from !== from || prev.to !== to || String(prev.amount) !== amount.toString()) {
        fail("TRANSFER_IDEMPOTENCY_MISMATCH", "Idempotency key already used for a different transfer.");
      }
      return { ...prev, replayed: true };
    }
    const fromBal = this.balances.get(from) ?? 0n;
    if (fromBal < amount) fail("TRANSFER_INSUFFICIENT", "Insufficient balance.");
    // atomic apply
    this.balances.set(from, fromBal - amount);
    const toBal = this.balances.get(to) ?? 0n;
    this.balances.set(to, toBal + amount);
    const record = Object.freeze({
      id: idempotencyKey, from, to, amount: amount.toString(), createdAt: Date.now(), replayed: false,
    });
    this.transfers.set(idempotencyKey, record);
    this.history.push(record);
    this._persist();
    return { ...record };
  }

  // Batch transfer: all-or-nothing. If any fails, none apply.
  batchTransfer(transfers) {
    if (!Array.isArray(transfers)) fail("TRANSFER_BATCH_INVALID", "Transfers must be an array.");
    // validate first
    for (const t of transfers) {
      if (!t || typeof t !== "object") fail("TRANSFER_BATCH_ITEM_INVALID", "Invalid transfer item.");
    }
    // snapshot (in-memory + durable file) so a failed batch can be rolled back
    // both in memory and on disk, preventing partial persists from surviving a restart.
    const snapshot = new Map(this.balances);
    const snapshotTransfers = new Map(this.transfers);
    const snapshotHistory = [...this.history];
    let snapshotFile = null;
    if (this.filePath) {
      try {
        if (this.fs && typeof this.fs.readFileSync === "function") snapshotFile = this.fs.readFileSync(this.filePath, "utf8");
        else snapshotFile = readFileSync(this.filePath, "utf8");
      } catch { snapshotFile = null; }
    }
    const results = [];
    try {
      for (const t of transfers) {
        results.push(this.transfer(t));
      }
    } catch (e) {
      // rollback
      this.balances = snapshot;
      this.transfers = snapshotTransfers;
      this.history = snapshotHistory;
      if (this.filePath && snapshotFile !== null) {
        try {
          atomicWrite(this.filePath, snapshotFile);
        } catch {
          try {
            if (this.fs && typeof this.fs.writeFileSync === "function") this.fs.writeFileSync(this.filePath, snapshotFile, "utf8");
            else writeFileSync(this.filePath, snapshotFile, "utf8");
          } catch { /* best effort */ }
        }
      }
      throw e;
    }
    return Object.freeze(results);
  }

  recover() {
    if (!this.filePath) return { recovered: false, source: "memory" };
    const bak = join(dirname(this.filePath), `${basename(this.filePath)}.bak`);
    if (existsSync(this.filePath)) {
      try {
        this.balances.clear();
        this.transfers.clear();
        this.history = [];
        this.load();
        return { recovered: true, source: "main" };
      } catch {
        if (existsSync(bak)) {
          copyFileSync(bak, this.filePath);
          this.balances.clear();
          this.transfers.clear();
          this.history = [];
          this.load();
          return { recovered: true, source: "backup" };
        }
      }
    }
    if (existsSync(bak)) {
      copyFileSync(bak, this.filePath);
      this.balances.clear();
      this.transfers.clear();
      this.history = [];
      this.load();
      return { recovered: true, source: "backup" };
    }
    fail("TRANSFER_LEDGER_UNRECOVERABLE", "Transfer ledger unrecoverable.");
  }

  stats() {
    return Object.freeze({
      accounts: this.balances.size,
      transfers: this.transfers.size,
      history: this.history.length,
    });
  }
}
