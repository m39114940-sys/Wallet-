// Deterministic transaction lifecycle for SNN transactions.
//
// States: Received -> Validated -> Accepted -> Pending -> Executing ->
//         Executed / Failed / Rejected -> Settled.
//
// Every state change goes through transition(). Invalid changes throw a named
// error. A durable record (WAL-style JSON file) makes replay and restart
// idempotent: a repeated tx id, or a repeated receipt, is a no-op.

import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { TxConflictTracker } from "./tx-conflict.js";

let txIdFromCore = null;
try {
  const core = await import("../chain/core.js");
  txIdFromCore = typeof core.txId === "function" ? core.txId : null;
} catch {
  txIdFromCore = null;
}

const STATES = Object.freeze({
  Received: "Received",
  Validated: "Validated",
  Accepted: "Accepted",
  Pending: "Pending",
  Executing: "Executing",
  Executed: "Executed",
  Failed: "Failed",
  Rejected: "Rejected",
  Settled: "Settled",
});

const STATE_LIST = Object.freeze(Object.values(STATES));

const ALLOWED = new Map([
  [STATES.Received, new Set([STATES.Validated, STATES.Rejected])],
  [STATES.Validated, new Set([STATES.Accepted, STATES.Rejected])],
  [STATES.Accepted, new Set([STATES.Pending])],
  [STATES.Pending, new Set([STATES.Executing])],
  [STATES.Executing, new Set([STATES.Executed, STATES.Failed])],
  [STATES.Executed, new Set([STATES.Settled])],
  [STATES.Failed, new Set([STATES.Settled])],
  [STATES.Rejected, new Set([STATES.Settled])],
  [STATES.Settled, new Set()],
]);

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function canonical(value) {
  return JSON.stringify(value);
}

function sha256Hex(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function now() {
  return Date.now();
}

function isBigIntLike(value) {
  return typeof value === "bigint" || (Number.isSafeInteger(value) && value >= 0);
}

function toMicro(value) {
  if (typeof value === "bigint") return value;
  if (typeof value === "string") {
    try { return BigInt(value); } catch { return 0n; }
  }
  if (Number.isSafeInteger(value)) return BigInt(value);
  return 0n;
}

function clone(value) {
  if (value === undefined) return undefined;
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value, (_key, item) =>
      typeof item === "bigint" ? item.toString() : item));
  }
}

export function txIdOf(tx) {
  if (typeof tx === "string") return tx;
  if (tx === null || typeof tx !== "object") fail("TX_LIFECYCLE_TX_INVALID");
  if (typeof tx.txId === "string") return tx.txId;
  if (typeof tx.id === "string") return tx.id;
  if (txIdFromCore) {
    try {
      const id = txIdFromCore(tx);
      if (typeof id === "string") return id;
    } catch {
      // Fall through to the deterministic hash below.
    }
  }
  return sha256Hex(canonical(tx));
}

function validateTxId(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) {
    fail("TX_LIFECYCLE_TXID_INVALID");
  }
}

export class TransactionLifecycle {
  constructor(options = {}) {
    if (options === null || typeof options !== "object" || Array.isArray(options)) {
      fail("TX_LIFECYCLE_OPTIONS_INVALID");
    }
    this.states = STATES;
    this.path = null;
    if (typeof options.path === "string" && options.path.length > 0) {
      this.path = resolve(options.path);
    } else if (typeof options.dataDir === "string" && options.dataDir.length > 0) {
      const file = typeof options.fileName === "string" && options.fileName.length > 0
        ? options.fileName
        : "tx-lifecycle.json";
      this.path = join(resolve(options.dataDir), file);
    }
    this.records = new Map();
    this.receipts = new Map();
    const maxEntries = Number.isSafeInteger(options.maxEntries) ? options.maxEntries : 10000;
    this.maxEntries = maxEntries;
    this.entries = new Map();
    this.pending = new Set();
    this.conflicts = new TxConflictTracker();
    if (this.path && existsSync(this.path)) this.#load();
  }

  #load() {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(this.path, "utf8"));
    } catch {
      fail("TX_LIFECYCLE_STORE_CORRUPT");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray(parsed.records)) {
      fail("TX_LIFECYCLE_STORE_CORRUPT");
    }
    for (const record of parsed.records) {
      if (!record || typeof record !== "object" || Array.isArray(record)) fail("TX_LIFECYCLE_STORE_CORRUPT");
      validateTxId(record.txId);
      if (!STATE_LIST.includes(record.state)) fail("TX_LIFECYCLE_STORE_CORRUPT");
      const normalized = {
        ...record,
        feesDeducted: toMicro(record.feesDeducted),
        refunded: toMicro(record.refunded),
        sendFee: toMicro(record.sendFee),
        executionFee: toMicro(record.executionFee),
        holdAmount: toMicro(record.holdAmount),
        history: Array.isArray(record.history) ? record.history : [],
        receipt: record.receipt ? {
          ...record.receipt,
          feesDeducted: toMicro(record.receipt.feesDeducted),
          refunded: toMicro(record.receipt.refunded),
          sendFee: toMicro(record.receipt.sendFee),
          executionFee: toMicro(record.receipt.executionFee),
        } : null,
      };
      this.records.set(normalized.txId, normalized);
      if (normalized.receipt) this.receipts.set(normalized.txId, normalized.receipt);
    }
  }

  #persist() {
    if (!this.path) return;
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = join(dirname(this.path), `.tx-lifecycle.${process.pid}.${randomUUID()}.tmp`);
    const payload = JSON.stringify({
      version: 1,
      records: [...this.records.values()].map((record) => ({
        ...record,
        feesDeducted: record.feesDeducted.toString(),
        refunded: record.refunded.toString(),
        sendFee: record.sendFee.toString(),
        executionFee: record.executionFee.toString(),
        holdAmount: record.holdAmount.toString(),
        receipt: record.receipt ? {
          ...record.receipt,
          feesDeducted: record.receipt.feesDeducted !== undefined && record.receipt.feesDeducted !== null
            ? String(record.receipt.feesDeducted) : record.receipt.feesDeducted,
          refunded: record.receipt.refunded !== undefined && record.receipt.refunded !== null
            ? String(record.receipt.refunded) : record.receipt.refunded,
          sendFee: record.receipt.sendFee !== undefined && record.receipt.sendFee !== null
            ? String(record.receipt.sendFee) : record.receipt.sendFee,
          executionFee: record.receipt.executionFee !== undefined && record.receipt.executionFee !== null
            ? String(record.receipt.executionFee) : record.receipt.executionFee,
        } : null,
      })),
    });
    let fd;
    try {
      fd = openSync(temporary, "wx", 0o600);
      writeFileSync(fd, payload);
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      renameSync(temporary, this.path);
      if (process.platform !== "win32") {
        const dirFd = openSync(dirname(this.path), "r");
        try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
      }
    } catch (error) {
      if (fd !== undefined) closeSync(fd);
      try { unlinkSync(temporary); } catch {}
      fail("TX_LIFECYCLE_STORE_WRITE_FAILED");
    }
  }

  #record(txId, tx, meta = {}) {
    validateTxId(txId);
    const record = {
      txId,
      tx: tx === undefined ? null : clone(tx),
      state: STATES.Received,
      createdAt: now(),
      updatedAt: now(),
      sendFee: toMicro(meta.sendFee ?? 0),
      executionFee: toMicro(meta.executionFee ?? 0),
      feesDeducted: 0n,
      refunded: 0n,
      holdAmount: toMicro(meta.holdAmount ?? 0),
      block: meta.block ?? null,
      receipt: null,
      error: null,
      history: [{ from: null, to: STATES.Received, at: now() }],
      meta: meta && typeof meta === "object" && !Array.isArray(meta) ? clone(meta) : {},
    };
    this.records.set(txId, record);
    this.#persist();
    return record;
  }

  receive(tx, meta = {}) {
    const txId = txIdOf(tx);
    const existing = this.records.get(txId);
    if (existing) return clone(existing);
    return clone(this.#record(txId, tx, meta));
  }

  // Alias used by callers that prefer a verb.
  received(tx, meta = {}) {
    return this.receive(tx, meta);
  }

  get(txId) {
    validateTxId(txId);
    const record = this.records.get(txId);
    return record ? clone(record) : null;
  }

  status(txId) {
    const record = this.get(txId);
    if (!record) return { txId, state: "UNKNOWN", receipt: null };
    return clone(record);
  }

  has(txId) {
    validateTxId(txId);
    return this.records.has(txId);
  }

  size() {
    return this.records.size;
  }

  transition(txId, nextState, details = {}) {
    validateTxId(txId);
    if (!STATE_LIST.includes(nextState)) fail("TX_LIFECYCLE_STATE_INVALID");
    const record = this.records.get(txId);
    if (!record) fail("TX_LIFECYCLE_TX_NOT_FOUND");
    if (record.state === nextState) {
      // Idempotent no-op for an exact repeated transition request.
      if (details && details.force !== true) return clone(record);
    }
    if (!ALLOWED.get(record.state) || !ALLOWED.get(record.state).has(nextState)) {
      fail("TX_LIFECYCLE_INVALID_TRANSITION");
    }
    const detailObject = details && typeof details === "object" && !Array.isArray(details) ? details : {};
    if (detailObject.block !== undefined) record.block = detailObject.block;
    if (detailObject.error !== undefined) record.error = detailObject.error;
    if (detailObject.sendFee !== undefined) record.sendFee = toMicro(detailObject.sendFee);
    if (detailObject.executionFee !== undefined) record.executionFee = toMicro(detailObject.executionFee);
    if (detailObject.feesDeducted !== undefined) record.feesDeducted = toMicro(detailObject.feesDeducted);
    if (detailObject.refunded !== undefined) record.refunded = toMicro(detailObject.refunded);
    if (detailObject.receipt !== undefined) {
      record.receipt = clone(detailObject.receipt);
      this.receipts.set(txId, record.receipt);
    }
    if (detailObject.meta !== undefined && detailObject.meta !== null && typeof detailObject.meta === "object" && !Array.isArray(detailObject.meta)) {
      record.meta = { ...record.meta, ...clone(detailObject.meta) };
    }
    record.state = nextState;
    record.updatedAt = now();
    record.history.push({ from: record.history[record.history.length - 1].to, to: nextState, at: now() });
    this.#persist();
    return clone(record);
  }

  // Convenience transition helpers.
  validate(txId, details = {}) { return this.transition(txId, STATES.Validated, details); }
  reject(txId, details = {}) {
    const d = details && typeof details === "object" && !Array.isArray(details) ? details : { reason: details };
    return this.transition(txId, STATES.Rejected, d);
  }
  accept(txId, details = {}) { return this.transition(txId, STATES.Accepted, details); }
  pend(txId, details = {}) { return this.transition(txId, STATES.Pending, details); }
  pending(txId, details = {}) { return this.pend(txId, details); }
  startExecution(txId, details = {}) { return this.transition(txId, STATES.Executing, details); }
  executing(txId, details = {}) { return this.startExecution(txId, details); }
  executed(txId, details = {}) { return this.transition(txId, STATES.Executed, details); }
  fail(txId, details = {}) { return this.transition(txId, STATES.Failed, details); }
  failed(txId, details = {}) { return this.fail(txId, details); }
  settle(txId, details = {}) { return this.transition(txId, STATES.Settled, details); }
  settled(txId, details = {}) { return this.settle(txId, details); }

  // Aliases for the single transition entry point.
  advance(txId, nextState, details = {}) { return this.transition(txId, nextState, details); }
  move(txId, nextState, details = {}) { return this.transition(txId, nextState, details); }
  transitionTo(txId, nextState, details = {}) { return this.transition(txId, nextState, details); }
  setState(txId, nextState, details = {}) { return this.transition(txId, nextState, details); }

  #makeReceipt(record) {
    if (record.receipt) return record.receipt;
    const receipt = {
      txId: record.txId,
      state: record.state,
      feesDeducted: record.feesDeducted,
      refunded: record.refunded,
      sendFee: record.sendFee,
      executionFee: record.executionFee,
      block: record.block,
      createdAt: now(),
    };
    record.receipt = receipt;
    this.receipts.set(record.txId, receipt);
    return receipt;
  }

  #ensureReceived(tx, meta) {
    const txId = txIdOf(tx);
    let record = this.records.get(txId);
    if (!record) record = this.#record(txId, tx, meta);
    return record;
  }

  #ensurePath(txId, target, details = {}) {
    const record = this.records.get(txId);
    if (!record) fail("TX_LIFECYCLE_TX_NOT_FOUND");
    // Auto-advance through the normal pre-execution path when a caller jumps
    // to a later state. This keeps the state machine strict while allowing
    // concise callers.
    const order = [STATES.Received, STATES.Validated, STATES.Accepted, STATES.Pending];
    const index = order.indexOf(record.state);
    const targetIndex = order.indexOf(target);
    if (index >= 0 && targetIndex >= 0 && targetIndex > index) {
      for (let i = index + 1; i <= targetIndex; i++) {
        this.transition(txId, order[i], details);
      }
    }
  }

  async execute(tx, options = {}) {
    const opts = options && typeof options === "object" && !Array.isArray(options) ? options : {};
    const record0 = this.#ensureReceived(tx, opts);
    const txId = record0.txId;
    // Replay: an already finished transaction returns its existing receipt.
    const existing = this.records.get(txId);
    if (existing && (existing.state === STATES.Executed || existing.state === STATES.Failed) && existing.receipt) {
      return clone(existing.receipt);
    }
    if (existing && existing.receipt && this.receipts.has(txId)) {
      return clone(this.receipts.get(txId));
    }

    let record = this.records.get(txId);
    if (record.state === STATES.Executing) {
      // Resume after a crash: do not create a duplicate Executing transition.
    } else if (record.state === STATES.Pending) {
      this.transition(txId, STATES.Executing, opts);
    } else {
      fail("TX_LIFECYCLE_INVALID_TRANSITION");
    }
    record = this.records.get(txId);

    // If a previous crash left this transaction Executing, resume without
    // re-running a completed fee deduction.
    let result;
    try {
      if (typeof opts.execute === "function") {
        result = await opts.execute(clone(record));
      } else {
        result = { ok: true, feesDeducted: opts.executionFee ?? 0, block: opts.block ?? record.block };
      }
    } catch (error) {
      result = { ok: false, feesDeducted: 0, error: error && error.message ? error.message : String(error) };
    }

    const ok = result && result.ok !== false;
    let chargedCandidate = result && result.feesDeducted !== undefined ? result.feesDeducted : (opts.executionFee ?? 0);
    if (record.feesDeducted > 0n && (chargedCandidate === undefined || chargedCandidate === null)) {
      chargedCandidate = record.feesDeducted;
    }
    const charged = record.feesDeducted > 0n && (result && result.feesDeducted === undefined)
      ? record.feesDeducted
      : toMicro(chargedCandidate);
    const refunded = toMicro(result && result.refunded !== undefined ? result.refunded : 0);
    const block = result && result.block !== undefined ? result.block : (opts.block ?? record.block);
    const nextState = ok ? STATES.Executed : STATES.Failed;

    // Persist the charged amount before the final transition so a crash cannot
    // lose the "fees deducted exactly once" fact.
    record.feesDeducted = charged;
    record.refunded = refunded;
    record.block = block;
    record.error = result && result.error ? result.error : null;
    this.#persist();

    this.transition(txId, nextState, {
      feesDeducted: charged,
      refunded,
      block,
      error: record.error,
    });
    record = this.records.get(txId);
    const receipt = this.#makeReceipt(record);
    record.receipt = receipt;
    this.receipts.set(txId, receipt);
    this.#persist();
    return clone(receipt);
  }

  receipt(txId) {
    validateTxId(txId);
    const record = this.records.get(txId);
    if (!record) return null;
    return record.receipt ? clone(record.receipt) : null;
  }

  receipts() {
    return [...this.receipts.values()].map(clone);
  }

  // Invariant check. Returns { ok, errors }.
  checkInvariants() {
    const errors = [];
    for (const record of this.records.values()) {
      const chargedOnce = record.feesDeducted >= 0n;
      if (!chargedOnce) errors.push(`negative fees: ${record.txId}`);
      const chargedFailed = record.state === STATES.Failed && record.feesDeducted > 0n;
      const receiptAllowed = record.state === STATES.Executed ||
        chargedFailed ||
        record.state === STATES.Settled;
      if ((record.state === STATES.Executed || chargedFailed) && !record.receipt) {
        errors.push(`missing receipt: ${record.txId}`);
      }
      if (record.receipt && !receiptAllowed) {
        errors.push(`unexpected receipt: ${record.txId}`);
      }
      if (record.receipt && record.receipt.txId !== record.txId) {
        errors.push(`receipt tx mismatch: ${record.txId}`);
      }
    }
    return { ok: errors.length === 0, errors };
  }

  invariants() {
    return this.checkInvariants();
  }

  assertInvariants() {
    const result = this.checkInvariants();
    if (!result.ok) fail("TX_LIFECYCLE_INVARIANT_VIOLATION");
    return result;
  }

  // Restart helper: returns records that were left Executing.
  pendingExecutions() {
    return [...this.records.values()]
      .filter((record) => record.state === STATES.Executing)
      .map(clone);
  }

  holdFee(txId, amount) {
    validateTxId(txId);
    const record = this.records.get(txId);
    if (!record) fail("TX_LIFECYCLE_TX_NOT_FOUND");
    record.holdAmount = toMicro(amount);
    record.updatedAt = now();
    this.#persist();
    return clone(record);
  }

  settleFee(txId, { charged = 0, released = 0 } = {}) {
    validateTxId(txId);
    const record = this.records.get(txId);
    if (!record) fail("TX_LIFECYCLE_TX_NOT_FOUND");
    record.feesDeducted = toMicro(charged);
    record.refunded = toMicro(released);
    record.holdAmount = 0n;
    record.updatedAt = now();
    this.#persist();
    return clone(record);
  }

  reconcileHolds() {
    for (const record of this.records.values()) {
      if (record.holdAmount > 0n && (record.state === STATES.Executed || record.state === STATES.Failed || record.state === STATES.Rejected || record.state === STATES.Settled)) {
        if (record.state === STATES.Failed || record.state === STATES.Rejected) {
          record.refunded = record.holdAmount;
        } else {
          record.feesDeducted = record.holdAmount;
        }
        record.holdAmount = 0n;
      }
    }
    this.#persist();
  }

  close() {
    this.#persist();
  }

  // Legacy TxLifecycle compatibility (PENDING/INCLUDED/FINALIZED/DROPPED).
  #legacyBlockTxs(block) {
    if (!block || !Array.isArray(block.txs)) return [];
    return block.txs.map((item) => {
      if (typeof item === "string") return item;
      if (item === null || typeof item !== "object") return null;
      if (typeof item.txId === "string") return item.txId;
      if (typeof item.id === "string") return item.id;
      try { return txIdFromCore ? txIdFromCore(item) : null; } catch { return null; }
    }).filter((id) => typeof id === "string");
  }

  trackAccepted(txId, { height = null } = {}) {
    if (typeof txId !== "string") return;
    if (this.entries.size >= this.maxEntries && !this.entries.has(txId)) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) {
        this.entries.delete(oldest);
        this.pending.delete(oldest);
      }
    }
    this.pending.add(txId);
    this.entries.set(txId, {
      txId,
      state: "PENDING",
      height: height === undefined ? null : height,
      blockHash: null,
      confirmations: 0,
      updatedAt: now(),
    });
  }

  dropPending(txId) {
    const entry = this.entries.get(txId);
    if (!entry || entry.state !== "PENDING") return;
    this.pending.delete(txId);
    this.entries.set(txId, { ...entry, state: "DROPPED", updatedAt: now() });
  }

  onBlockCommitted(block) {
    if (!block) return;
    this.conflicts.commitBlock(block);
    const height = Number.isInteger(block.height) ? block.height : null;
    const hash = typeof block.hash === "string" ? block.hash : null;
    for (const id of this.#legacyBlockTxs(block)) {
      if (this.entries.size >= this.maxEntries && !this.entries.has(id)) {
        const oldest = this.entries.keys().next().value;
        if (oldest !== undefined) { this.entries.delete(oldest); this.pending.delete(oldest); }
      }
      this.pending.delete(id);
      this.entries.set(id, {
        txId: id,
        state: "INCLUDED",
        height,
        blockHash: hash,
        confirmations: 1,
        updatedAt: now(),
      });
    }
  }

  conflictOf(tx) { return this.conflicts.conflictOf(tx); }

  admitTx(tx) { return this.conflicts.admit(tx); }

  onReorg({ removedBlocks = [], addedBlocks = [] } = {}) {
    for (const block of addedBlocks || []) this.onBlockCommitted(block);
    const addedIds = new Set();
    for (const block of addedBlocks || []) for (const id of this.#legacyBlockTxs(block)) addedIds.add(id);
    for (const block of removedBlocks || []) {
      for (const id of this.#legacyBlockTxs(block)) {
        if (addedIds.has(id)) continue;
        const entry = this.entries.get(id);
        if (!entry || (entry.state !== "INCLUDED" && entry.state !== "FINALIZED")) continue;
        if (this.pending.has(id)) {
          this.entries.set(id, { txId: id, state: "PENDING", height: entry.height, blockHash: null, confirmations: 0, updatedAt: now() });
        } else {
          this.entries.set(id, { txId: id, state: "DROPPED", height: entry.height, blockHash: null, confirmations: 0, updatedAt: now() });
        }
      }
    }
  }

  onBlockFinalized(height) {
    if (!Number.isInteger(height)) return;
    for (const [id, entry] of this.entries) {
      if (entry.state === "INCLUDED" && Number.isInteger(entry.height) && entry.height <= height) {
        this.entries.set(id, { ...entry, state: "FINALIZED", confirmations: Math.max(1, height - entry.height + 1), updatedAt: now() });
      }
    }
  }

  status(txId) {
    if (typeof txId !== "string") return { txId, state: "UNKNOWN" };
    if (this.entries.has(txId)) {
      const entry = this.entries.get(txId);
      return { ...entry };
    }
    if (this.records.has(txId)) {
      return clone(this.records.get(txId));
    }
    // Legacy unknown shape.
    return { txId, state: "UNKNOWN", height: null, blockHash: null, confirmations: 0, updatedAt: now() };
  }

}

// Backwards-compatible alias for the original implementation name.
export { TransactionLifecycle as TxLifecycle };
export { TransactionLifecycle as TransactionStateMachine };
export { TransactionLifecycle as TxStateMachine };
export { TransactionLifecycle as TxLifecycleV2 };

export function createTxLifecycle(options = {}) {
  return new TransactionLifecycle(options);
}

export { STATES as TX_STATES };
