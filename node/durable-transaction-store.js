// B102 — Durable transaction store with a single explicit lifecycle.
//
// States: created -> signed -> submitted -> accepted -> confirmed
// Terminal: confirmed, failed, dropped.
// Atomic, crash-safe persistence via storage-recovery helpers. Idempotent recovery.

import { readCrashSafeJson, writeCrashSafeJson, StorageRecoveryError } from "./storage-recovery.js";

export const TRANSACTION_STATES = Object.freeze([
  "created",
  "signed",
  "submitted",
  "accepted",
  "confirmed",
  "failed",
  "dropped",
]);

export const TERMINAL_STATES = Object.freeze(new Set(["confirmed", "failed", "dropped"]));

const ALLOWED = Object.freeze({
  created: new Set(["signed", "failed", "dropped"]),
  signed: new Set(["submitted", "failed", "dropped"]),
  submitted: new Set(["accepted", "failed", "dropped"]),
  accepted: new Set(["confirmed", "failed", "dropped"]),
  confirmed: new Set([]),
  failed: new Set([]),
  dropped: new Set([]),
});

export class DurableTransactionStoreError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "DurableTransactionStoreError";
    this.code = code;
  }
}

const fail = (code, message) => { throw new DurableTransactionStoreError(code, message); };

function now() { return Date.now(); }

export class DurableTransactionStore {
  constructor({ path, now: nowFn = now, backup = true, fs = null } = {}) {
    if (typeof path !== "string" || path.length === 0) fail("TX_STORE_PATH_INVALID", "path required");
    this.path = path;
    this.now = typeof nowFn === "function" ? nowFn : now;
    this.backup = backup === true;
    this.fs = fs;
    this.transactions = new Map();
    this.load();
  }

  #backupPath() { return this.path + ".bak"; }

  load() {
    let data = null;
    try {
      data = readCrashSafeJson(this.path, { code: "TX_STORE_CORRUPT" });
    } catch (e) {
      // try backup
      try {
        const bak = readCrashSafeJson(this.#backupPath(), { code: "TX_STORE_CORRUPT" });
        if (bak) { data = bak; }
        else throw e;
      } catch {
        throw e;
      }
    }
    this.transactions.clear();
    if (data && Array.isArray(data.transactions)) {
      for (const t of data.transactions) {
        if (t && typeof t.id === "string") {
          this.transactions.set(t.id, { ...t });
        }
      }
    }
    return this;
  }

  recover() { return this.load(); }

  #persist() {
    const data = { version: 1, transactions: [...this.transactions.values()] };
    writeCrashSafeJson(this.path, data, { fs: this.fs });
    if (this.backup) {
      try { writeCrashSafeJson(this.#backupPath(), data, { fs: this.fs }); } catch { /* best effort */ }
    }
  }

  create(id, payload = {}) {
    if (typeof id !== "string" || id.length === 0) fail("TX_ID_INVALID", "id required");
    if (this.transactions.has(id)) fail("TX_DUPLICATE", "transaction already exists");
    const tx = { id, state: "created", payload: payload ?? {}, createdAt: this.now(), updatedAt: this.now(), history: ["created"] };
    this.transactions.set(id, tx);
    this.#persist();
    return { ...tx };
  }

  get(id) {
    const t = this.transactions.get(id);
    return t ? { ...t } : null;
  }

  transition(id, to) {
    if (!TRANSACTION_STATES.includes(to)) fail("TX_STATE_UNKNOWN", "unknown state");
    const tx = this.transactions.get(id);
    if (!tx) fail("TX_NOT_FOUND", "transaction not found");
    if (TERMINAL_STATES.has(tx.state)) fail("TX_TERMINAL", "transaction is terminal");
    if (!ALLOWED[tx.state].has(to)) fail("TX_TRANSITION_ILLEGAL", `illegal transition ${tx.state} -> ${to}`);
    // double-payment guard: confirmed cannot be re-submitted/paid
    if (tx.state === "confirmed") fail("TX_ALREADY_CONFIRMED", "already confirmed");
    tx.state = to;
    tx.updatedAt = this.now();
    tx.history = [...(tx.history || []), to];
    this.transactions.set(id, tx);
    this.#persist();
    return { ...tx };
  }

  // convenience
  sign(id) { return this.transition(id, "signed"); }
  submit(id) { return this.transition(id, "submitted"); }
  accept(id) { return this.transition(id, "accepted"); }
  confirm(id) { return this.transition(id, "confirmed"); }
  fail(id) { return this.transition(id, "failed"); }
  drop(id) { return this.transition(id, "dropped"); }

  list() { return [...this.transactions.values()].map(t => ({ ...t })); }

  isConfirmed(id) {
    const t = this.transactions.get(id);
    return !!t && t.state === "confirmed";
  }
}