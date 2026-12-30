import { createHash } from "node:crypto";
import { DurableTransactionStore } from "./durable-transaction-store.js";
import { computeUnifiedFee } from "./dynamic-unified-fees.js";
import { splitBaseFee } from "../econ/fee-policy.js";

function big(v) { return typeof v === "bigint" ? v : BigInt(v ?? 0); }

export class EvmFeeBlockError extends Error { constructor(code, message) { super(message); this.code = code; } }
const fail = (code, msg) => { throw new EvmFeeBlockError(code, msg); };

export class EvmFeeBlockExecutor {
  constructor({ storePath, utilisationBps = 0n } = {}) {
    if (!storePath) fail("EFB_STORE_PATH_REQUIRED", "storePath required");
    this.store = new DurableTransactionStore({ path: storePath });
    this.utilisationBps = utilisationBps;
    this.snn = new Map();
    this.evm = new Map(); // address -> { balance: bigint, nonce: number }
    this.validators = 0n;
    this.treasury = 0n;
    this.burn = 0n;
    this.receipts = [];
  }

  creditSnn(user, amount) { this.snn.set(user, (this.snn.get(user) ?? 0n) + big(amount)); }
  creditEvm(addr, amount) {
    const a = this.evm.get(addr) ?? { balance: 0n, nonce: 0 };
    a.balance += big(amount);
    this.evm.set(addr, a);
  }

  #snnBal(user) { return this.snn.get(user) ?? 0n; }

  stateRoot() {
    const obj = {
      snn: [...this.snn.entries()].sort().map(([k, v]) => [k, v.toString()]),
      evm: [...this.evm.entries()].sort().map(([k, v]) => [k, v.balance.toString(), v.nonce]),
      validators: this.validators.toString(),
      treasury: this.treasury.toString(),
      burn: this.burn.toString(),
    };
    return createHash("sha256").update(JSON.stringify(obj)).digest("hex");
  }

  async processBlock(block) {
    const snnTransfers = block?.snnTransfers ?? [];
    const evmTxs = block?.evmTxs ?? [];
    const results = [];
    // SNN transfers
    for (const tx of snnTransfers) {
      const id = tx.id ?? `snn:${tx.from}:${tx.nonce ?? 0}`;
      const existing = this.store.get(id);
      if (existing && (existing.state === "confirmed" || existing.state === "failed")) {
        results.push({ id, skipped: true, state: existing.state });
        continue;
      }
      if (!existing) {
        const fee = computeUnifiedFee({ utilisationBps: this.utilisationBps, resourceUnits: 0n });
        const total = fee.totalFee;
        const amount = big(tx.amount);
        if (this.#snnBal(tx.from) < amount + total) {
          this.store.create(id, { kind: "snn" });
          this.store.fail ? this.store.fail(id) : this.store.transition(id, "failed");
          results.push({ id, success: false, reason: "INSUFFICIENT" });
          continue;
        }
        this.store.create(id, { kind: "snn" });
        this.store.sign(id);
        this.store.submit(id);
        this.store.accept(id);
        // charge
        this.snn.set(tx.from, this.#snnBal(tx.from) - amount - total);
        this.snn.set(tx.to, (this.snn.get(tx.to) ?? 0n) + amount);
        // split fee
        const sp = fee.split;
        this.validators += sp.validators;
        this.treasury += sp.treasury;
        this.burn += sp.burn;
        this.store.confirm(id);
        results.push({ id, success: true, fee: total });
      }
    }
    // EVM txs
    for (const tx of evmTxs) {
      const id = tx.id ?? `evm:${tx.from}:${tx.nonce}`;
      const existing = this.store.get(id);
      if (existing && (existing.state === "confirmed" || existing.state === "failed")) {
        results.push({ id, skipped: true, state: existing.state });
        continue;
      }
      const from = tx.from;
      const acct = this.evm.get(from) ?? { balance: 0n, nonce: 0 };
      const gasLimit = big(tx.gasLimit ?? 21000n);
      const gasPrice = big(tx.gasPrice ?? 1n);
      const value = big(tx.value ?? 0n);
      const snnFee = computeUnifiedFee({ utilisationBps: this.utilisationBps, resourceUnits: gasLimit });
      const upfrontGas = gasLimit * gasPrice;
      const upfrontSnn = snnFee.totalFee;
      if (acct.nonce !== tx.nonce) {
        if (!existing) { this.store.create(id, { kind: "evm" }); this.store.fail(id); }
        results.push({ id, success: false, reason: "NONCE_MISMATCH" });
        continue;
      }
      if (acct.balance < value + upfrontGas || this.#snnBal(from) < upfrontSnn) {
        if (!existing) { this.store.create(id, { kind: "evm" }); this.store.fail(id); }
        results.push({ id, success: false, reason: "INSUFFICIENT" });
        continue;
      }
      if (!existing) {
        this.store.create(id, { kind: "evm" });
        this.store.sign(id);
        this.store.submit(id);
        this.store.accept(id);
      }
      // execute: charge actual gas (use provided actualGas or full)
      const actualGas = big(tx.actualGas ?? gasLimit);
      const gasFee = actualGas * gasPrice;
      const refundGas = upfrontGas - gasFee;
      // SNN fee refund excess execution
      const actualSnnFee = computeUnifiedFee({ utilisationBps: this.utilisationBps, resourceUnits: actualGas });
      const snnRefund = upfrontSnn - actualSnnFee.totalFee;
      // apply
      acct.balance = acct.balance - gasFee;
      if (!tx.shouldFail) {
        acct.balance = acct.balance - value;
        if (tx.to) {
          const toAcct = this.evm.get(tx.to) ?? { balance: 0n, nonce: 0 };
          toAcct.balance += value;
          this.evm.set(tx.to, toAcct);
        }
      }
      acct.nonce += 1;
      this.evm.set(from, acct);
      // SNN balances
      this.snn.set(from, this.#snnBal(from) - upfrontSnn);
      if (snnRefund > 0n) this.snn.set(from, this.#snnBal(from) + snnRefund);
      if (refundGas > 0n) {
        // refund gas to EVM balance
        const a = this.evm.get(from);
        a.balance += refundGas;
        this.evm.set(from, a);
      }
      // split SNN fee (actual)
      const sp = actualSnnFee.split;
      this.validators += sp.validators;
      this.treasury += sp.treasury;
      this.burn += sp.burn;
      if (tx.shouldFail) { this.store.fail(id); } else { this.store.confirm(id); }
      const receipt = { id, gasUsed: actualGas.toString(), status: tx.shouldFail ? 0 : 1 };
      this.receipts.push(receipt);
      results.push({ id, success: !tx.shouldFail, gasUsed: actualGas.toString(), snnFee: actualSnnFee.totalFee.toString() });
    }
    return { results, stateRoot: this.stateRoot(), receipts: this.receipts };
  }

  reload() { this.store.load(); }
}