import { mkdtempSync } from "node:fs"; // placeholder not used
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DurableTransactionStore } from "./durable-transaction-store.js";
import { computeUnifiedFee, refundExcess } from "./dynamic-unified-fees.js";
import { splitBaseFee } from "../econ/fee-policy.js";

function big(v) { return typeof v === "bigint" ? v : BigInt(v ?? 0); }

export class FeeWiringError extends Error { constructor(code, message) { super(message); this.code = code; } }
const fail = (code, msg) => { throw new FeeWiringError(code, msg); };

export class FeeWiring {
  constructor({ storePath, ledgerPath = null, utilisationBps = 0n, now = Date.now } = {}) {
    if (!storePath) fail("FW_STORE_PATH_REQUIRED", "storePath required");
    this.store = new DurableTransactionStore({ path: storePath });
    this.ledgerPath = ledgerPath;
    this.utilisationBps = utilisationBps;
    this.now = now;
    this.escrow = new Map(); // txId -> { fee, charged, settled }
    this.balances = new Map();
    this.validators = 0n;
    this.treasury = 0n;
    this.burn = 0n;
    this.settled = new Set();
    this.loadLedger();
  }

  loadLedger() {
    if (!this.ledgerPath || !existsSync(this.ledgerPath)) return;
    try {
      const d = JSON.parse(readFileSync(this.ledgerPath, "utf8"));
      for (const [k, v] of Object.entries(d.balances || {})) this.balances.set(k, BigInt(v));
      this.validators = BigInt(d.validators ?? 0);
      this.treasury = BigInt(d.treasury ?? 0);
      this.burn = BigInt(d.burn ?? 0);
      this.settled = new Set(d.settled || []);
    } catch { /* ignore */ }
  }

  persistLedger() {
    if (!this.ledgerPath) return;
    mkdirSync(dirname(this.ledgerPath), { recursive: true });
    const d = {
      balances: Object.fromEntries([...this.balances.entries()].map(([k, v]) => [k, v.toString()])),
      validators: this.validators.toString(),
      treasury: this.treasury.toString(),
      burn: this.burn.toString(),
      settled: [...this.settled],
    };
    writeFileSync(this.ledgerPath, JSON.stringify(d));
  }

  credit(user, amount) { this.balances.set(user, (this.balances.get(user) ?? 0n) + big(amount)); }
  balance(user) { return this.balances.get(user) ?? 0n; }

  #feeFor(resourceUnits) {
    return computeUnifiedFee({ utilisationBps: this.utilisationBps, resourceUnits });
  }

  submit(id, { from, resourceUnits = 0n, amount = 0n, evm = false, nonce = null } = {}) {
    if (this.store.get(id)) {
      // idempotent replay: already submitted
      const esc = this.escrow.get(id);
      return { id, replayed: true, fee: esc?.fee };
    }
    const fee = this.#feeFor(resourceUnits);
    const total = fee.totalFee;
    if ((this.balances.get(from) ?? 0n) < total + big(amount)) fail("FW_INSUFFICIENT", "insufficient balance");
    // charge max upfront into escrow
    this.balances.set(from, (this.balances.get(from) ?? 0n) - total - big(amount));
    // amount moves to recipient later at settle; hold amount in escrow too
    this.store.create(id, { from, resourceUnits: resourceUnits.toString(), evm, nonce });
    this.store.sign(id);
    this.store.submit(id);
    this.escrow.set(id, { from, to: null, amount: big(amount), fee, charged: total, refunded: 0n, evm, nonce, resourceUnits: big(resourceUnits) });
    return { id, replayed: false, fee };
  }

  accept(id) {
    const tx = this.store.get(id);
    if (!tx) fail("FW_NOT_FOUND", "tx not found");
    if (tx.state === "accepted" || tx.state === "confirmed" || tx.state === "failed") return tx;
    return this.store.accept(id);
  }

  execute(id, { actualUnits, success = true, recipient = null } = {}) {
    const tx = this.store.get(id);
    if (!tx) fail("FW_NOT_FOUND", "tx not found");
    const esc = this.escrow.get(id);
    if (!esc) fail("FW_NO_ESCROW", "no escrow");
    if (this.settled.has(id)) return { id, replayed: true };
    if (tx.state === "submitted") this.accept(id);
    const actualFee = computeUnifiedFee({ utilisationBps: this.utilisationBps, resourceUnits: actualUnits ?? esc.resourceUnits });
    const actualTotal = actualFee.totalFee;
    // refund excess execution (and any send diff none) 
    const excess = esc.charged - actualTotal;
    if (excess > 0n) {
      this.balances.set(esc.from, (this.balances.get(esc.from) ?? 0n) + excess);
      esc.refunded = excess;
    }
    esc.charged = actualTotal;
    esc.fee = actualFee;
    if (recipient) esc.to = recipient;
    if (success) {
      this.store.confirm ? this.store.confirm(id) : this.store.transition(id, "confirmed");
      // move amount to recipient
      if (esc.amount > 0n && esc.to) {
        this.balances.set(esc.to, (this.balances.get(esc.to) ?? 0n) + esc.amount);
      }
    } else {
      // refund amount too on failure
      this.balances.set(esc.from, (this.balances.get(esc.from) ?? 0n) + esc.amount);
      esc.amount = 0n;
      this.store.fail ? this.store.fail(id) : this.store.transition(id, "failed");
    }
    return { id, success, charged: actualTotal, refunded: excess };
  }

  settle(id) {
    if (this.settled.has(id)) return { id, replayed: true };
    const esc = this.escrow.get(id);
    if (!esc) fail("FW_NO_ESCROW", "no escrow");
    const split = splitBaseFee(esc.charged, { validatorsBps: esc.fee.split ? undefined : undefined });
    // use split from fee
    const sp = esc.fee.split ?? splitBaseFee(esc.charged);
    this.validators += sp.validators;
    this.treasury += sp.treasury;
    this.burn += sp.burn;
    this.settled.add(id);
    this.persistLedger();
    return { id, split: sp };
  }

  // replay after restart: reload store, settled set persisted
  reload() {
    this.store.load();
    this.loadLedger();
  }
}