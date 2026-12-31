// One explicit transaction lifecycle state machine (Piece 17, roadmap 2.1).
//
// States: Received -> Validated -> Queued -> Selected -> Executing -> Committed
// Terminal states: Committed, Rejected, Expired, Cancelled.
// Every state change goes through the transition table in this file.
// A durable transition log is optional; when attached, no in-memory state changes
// before the atomic log append succeeds.

import { createHash } from "node:crypto";
import { txId as computeTxId } from "../chain/core.js";
import { TxConflictTracker } from "./tx-conflict.js";

export const TX_STATES = Object.freeze([
  "Received",
  "Validated",
  "Queued",
  "Selected",
  "Executing",
  "Committed",
  "Rejected",
  "Expired",
  "Cancelled",
]);

export const TERMINAL_STATES = Object.freeze(new Set(["Committed", "Rejected", "Expired", "Cancelled"]));

const STATE_SET = new Set(TX_STATES);
const HASH_64 = /^[0-9a-f]{64}$/;
const FORWARD_PATH = ["Received", "Validated", "Queued", "Selected", "Executing", "Committed"];

// Each entry lists the target state and the explicit condition that allows it.
// Any pair absent from this table is refused with TX_TRANSITION_ILLEGAL.
export const TX_TRANSITION_TABLE = Object.freeze({
  Received: Object.freeze({
    Validated: "transaction shape, chain id, signature and sender checks passed",
    Rejected: "validation failed with a stable reason code",
    Expired: "submission expired before validation completed",
    Cancelled: "sender or node cancelled the submission",
  }),
  Validated: Object.freeze({
    Queued: "accepted into the mempool shadow state",
    Rejected: "validation was withdrawn or policy refused the transaction",
    Expired: "transaction expired before queueing completed",
    Cancelled: "sender or node cancelled the submission",
  }),
  Queued: Object.freeze({
    Selected: "selected for a candidate block",
    Rejected: "queue checks refused the transaction",
    Expired: "transaction expired while queued or was pruned after a state change",
    Cancelled: "sender or node cancelled the queued transaction",
  }),
  Selected: Object.freeze({
    Executing: "candidate block execution started",
    Rejected: "candidate block execution refused the transaction",
    Expired: "transaction is absent from the restored committed chain during recovery",
    Cancelled: "candidate block was abandoned before execution",
  }),
  Executing: Object.freeze({
    Committed: "block was committed and the transaction is in its committed transaction list",
    Rejected: "execution or apply failed with a stable reason code",
    Expired: "transaction is absent from the restored committed chain after an interrupted commit",
  }),
  Committed: Object.freeze({}),
  Rejected: Object.freeze({}),
  Expired: Object.freeze({}),
  Cancelled: Object.freeze({}),
});

function now() {
  return Date.now();
}

function canonical(value) {
  return JSON.stringify(value);
}

function sha256Hex(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function txIdOf(tx) {
  if (typeof tx === "string") return tx;
  if (tx === null || typeof tx !== "object") return "";
  if (typeof tx.txId === "string") return tx.txId;
  if (typeof tx.id === "string") return tx.id;
  try {
    const id = computeTxId(tx);
    if (typeof id === "string") return id;
  } catch {
    // Fall through to the deterministic hash below.
  }
  return sha256Hex(canonical(tx));
}

function assertTxId(txId) {
  if (typeof txId !== "string" || !HASH_64.test(txId)) {
    const error = new TypeError("txId must be a 64-character lowercase hex string");
    error.code = "BAD_TX_ID";
    throw error;
  }
}

function assertKnownState(state) {
  if (!STATE_SET.has(state)) {
    const error = new Error("TX_UNKNOWN_STATE");
    error.code = "TX_UNKNOWN_STATE";
    throw error;
  }
}

export function transitionAllowed(from, to) {
  if (from === null) return to === "Received";
  if (!STATE_SET.has(from) || !STATE_SET.has(to)) return false;
  return Object.prototype.hasOwnProperty.call(TX_TRANSITION_TABLE[from], to);
}

export function assertTransitionAllowed(from, to, { force = false } = {}) {
  // A quorum-certified commit may legitimately land after a transaction expired
  // locally. That single auditable override (TX_COMMITTED_AFTER_LOCAL_EXPIRY)
  // is the only terminal -> Committed transition permitted, and only when the
  // caller explicitly forces it.
  if (from !== null && TERMINAL_STATES.has(from) && !(force === true && to === "Committed")) {
    const error = new Error(`transaction state ${from} is terminal`);
    error.code = "TX_TRANSITION_TERMINAL";
    throw error;
  }
  if (!transitionAllowed(from, to)) {
    const error = new Error(`illegal transaction transition ${from ?? "none"} -> ${to}`);
    error.code = "TX_TRANSITION_ILLEGAL";
    throw error;
  }
}

export class TxLifecycle {
  #entries = new Map();
  #maxEntries;
  #log;
  #updatedAt;
  #conflicts = new TxConflictTracker();

  constructor({ maxEntries = 20_000, log = null, updatedAt = now, sealedTerminalEntries = [] } = {}) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
      throw new TypeError("maxEntries must be a positive safe integer");
    }
    this.#maxEntries = maxEntries;
    this.#log = log;
    this.#updatedAt = updatedAt;
    if (log !== null) {
      for (const entry of log.entries) this.#hydrate(entry);
    }
    // Compacted terminal histories remain known so they cannot re-enter or be rewritten.
    for (const entry of sealedTerminalEntries) {
      if (!TERMINAL_STATES.has(entry.to)) {
        const error = new Error("TX_LOG_STATE_MISMATCH");
        error.code = "TX_LOG_STATE_MISMATCH";
        throw error;
      }
      this.#entries.set(entry.txId, this.#makeEntry(entry.txId, entry.to, {
        reasonCode: entry.reasonCode,
        height: entry.height,
        blockHash: entry.blockHash,
        updatedAt: entry.at,
      }));
    }
  }

  get size() {
    return this.#entries.size;
  }

  conflictOf(tx) {
    return this.#conflicts.conflictOf(tx);
  }

  admitTx(tx) {
    return this.#conflicts.admit(tx);
  }

  #makeEntry(txId, state, { reasonCode = null, height = null, blockHash = null, updatedAt } = {}) {
    assertTxId(txId);
    assertKnownState(state);
    if (height !== null && (!Number.isSafeInteger(height) || height < 0)) {
      const error = new Error("TX_BAD_TRANSITION");
      error.code = "TX_BAD_TRANSITION";
      throw error;
    }
    if (blockHash !== null && (typeof blockHash !== "string" || !HASH_64.test(blockHash))) {
      const error = new Error("TX_BAD_TRANSITION");
      error.code = "TX_BAD_TRANSITION";
      throw error;
    }
    return Object.freeze({
      txId,
      state,
      reasonCode: reasonCode ?? null,
      height,
      blockHash,
      confirmations: state === "Committed" ? 1 : 0,
      updatedAt: Number.isSafeInteger(updatedAt) ? updatedAt : this.#updatedAt(),
    });
  }

  #hydrate(entry) {
    const previous = this.#entries.get(entry.txId)?.state ?? null;
    if (entry.from !== previous) {
      const error = new Error("TX_LOG_STATE_MISMATCH");
      error.code = "TX_LOG_STATE_MISMATCH";
      throw error;
    }
    const forced = entry.reasonCode === "TX_COMMITTED_AFTER_LOCAL_EXPIRY" &&
      previous !== null && TERMINAL_STATES.has(previous) && entry.to === "Committed";
    assertTransitionAllowed(previous, entry.to, { force: forced });
    this.#entries.set(entry.txId, this.#makeEntry(entry.txId, entry.to, {
      reasonCode: entry.reasonCode,
      height: entry.height,
      blockHash: entry.blockHash,
      updatedAt: entry.at,
    }));
  }

  #logEntry(entry) {
    return Object.freeze({
      txId: entry.txId,
      from: entry.from,
      to: entry.to,
      reasonCode: entry.reasonCode,
      height: entry.height,
      blockHash: entry.blockHash,
      at: entry.at,
    });
  }

  #previewTransition(entries, txId, to, options = {}) {
    const current = entries.get(txId) ?? null;
    const from = current?.state ?? null;
    if (current === null && to !== "Received") {
      const error = new Error("transaction must first enter Received");
      error.code = "TX_TRANSITION_ILLEGAL";
      throw error;
    }
    assertTransitionAllowed(from, to);
    const entry = this.#makeEntry(txId, to, { ...options, updatedAt: options.at });
    const at = entry.updatedAt;
    const logEntry = this.#logEntry({
      txId,
      from,
      to,
      reasonCode: options.reasonCode ?? null,
      height: options.height ?? null,
      blockHash: options.blockHash ?? null,
      at,
    });
    entries.set(txId, entry);
    return logEntry;
  }

  // First transition for a transaction. A repeated receive of a known transaction is idempotent and never regresses.
  receive(tx, options = {}) {
    const txId = txIdOf(tx);
    assertTxId(txId);
    const existing = this.#entries.get(txId);
    if (existing !== undefined) return this.#publicStatus(existing);
    if (this.#entries.size >= this.#maxEntries) {
      const error = new Error("transaction lifecycle log is full");
      error.code = "TX_LIFECYCLE_FULL";
      throw error;
    }
    const preview = new Map(this.#entries);
    const logEntry = this.#previewTransition(preview, txId, "Received", {
      reasonCode: options.reasonCode ?? "TX_RECEIVED",
      ...options,
    });
    if (this.#log !== null) this.#log.append(logEntry);
    this.#entries = preview;
    return this.#publicStatus(this.#entries.get(txId));
  }

  // The only API that changes a transaction state.
  transition(txId, to, options = {}) {
    assertTxId(txId);
    const current = this.#entries.get(txId);
    if (current === undefined) {
      const error = new Error("unknown transaction");
      error.code = "TX_UNKNOWN";
      throw error;
    }
    if (TERMINAL_STATES.has(current.state)) {
      const error = new Error(`transaction state ${current.state} is terminal`);
      error.code = "TX_TRANSITION_TERMINAL";
      throw error;
    }
    const preview = new Map(this.#entries);
    const logEntry = this.#previewTransition(preview, txId, to, options);
    if (this.#log !== null) this.#log.append(logEntry);
    this.#entries = preview;
    return this.#publicStatus(this.#entries.get(txId));
  }

  isTerminal(txId) {
    const entry = this.#entries.get(txId);
    return entry !== undefined && TERMINAL_STATES.has(entry.state);
  }

  // Explicit, auditable override used only after a quorum-certified block commits
  // a transaction that expired locally. Writes one transition row to the durable
  // log and makes the final state Committed. It never performs a partial write.
  forceCommitted(txId, options = {}) {
    assertTxId(txId);
    const current = this.#entries.get(txId);
    if (current === undefined) {
      const error = new Error("unknown transaction");
      error.code = "TX_UNKNOWN";
      throw error;
    }
    if (current.state === "Committed") {
      return this.status(txId);
    }
    const preview = new Map(this.#entries);
    const entry = this.#makeEntry(txId, "Committed", {
      reasonCode: options.reasonCode ?? "TX_COMMITTED_AFTER_LOCAL_EXPIRY",
      height: options.height ?? null,
      blockHash: options.blockHash ?? null,
      updatedAt: options.at,
    });
    const logEntry = this.#logEntry({
      txId,
      from: current.state,
      to: "Committed",
      reasonCode: options.reasonCode ?? "TX_COMMITTED_AFTER_LOCAL_EXPIRY",
      height: options.height ?? null,
      blockHash: options.blockHash ?? null,
      at: entry.updatedAt,
    });
    if (this.#log !== null) this.#log.append(logEntry);
    preview.set(txId, entry);
    this.#entries = preview;
    return this.#publicStatus(entry);
  }

  // Move a transaction along allowed forward steps until it reaches target.
  advanceTo(txId, target, options = {}) {
    assertTxId(txId);
    assertKnownState(target);
    const current = this.#entries.get(txId)?.state ?? null;
    if (current === target) return this.status(txId);
    if (current !== null && TERMINAL_STATES.has(current)) {
      const error = new Error(`transaction state ${current} is terminal`);
      error.code = "TX_TRANSITION_TERMINAL";
      throw error;
    }
    const targetIndex = FORWARD_PATH.indexOf(target);
    if (targetIndex < 0) {
      if (current === null) {
        const error = new Error("unknown transaction");
        error.code = "TX_UNKNOWN";
        throw error;
      }
      const preview = new Map(this.#entries);
      const logEntry = this.#previewTransition(preview, txId, target, options);
      if (this.#log !== null) this.#log.append(logEntry);
      this.#entries = preview;
      return this.#publicStatus(this.#entries.get(txId));
    }
    const start = current === null ? 0 : FORWARD_PATH.indexOf(current);
    if (start < 0 || start > targetIndex) {
      const error = new Error(`illegal transaction transition ${current ?? "none"} -> ${target}`);
      error.code = "TX_TRANSITION_ILLEGAL";
      throw error;
    }
    const preview = new Map(this.#entries);
    const prepared = [];
    for (let i = current === null ? 0 : start + 1; i <= targetIndex; i++) {
      const state = FORWARD_PATH[i];
      const reasonCode = i === targetIndex ? (options.reasonCode ?? null) : "TX_FORWARD";
      const height = state === "Committed" ? (options.height ?? null) : null;
      const blockHash = state === "Committed" ? (options.blockHash ?? null) : null;
      prepared.push(this.#previewTransition(preview, txId, state, { reasonCode, height, blockHash }));
    }
    if (this.#log !== null && prepared.length > 0) this.#log.appendMany(prepared);
    this.#entries = preview;
    return this.#publicStatus(this.#entries.get(txId));
  }

  // Reconcile the lifecycle with the currently committed chain.
  // Committed chain transactions move to Committed. Non-terminal entries absent from the chain expire,
  // except explicitly preserved Queued/Selected mempool transactions recovered from durable storage.
  // A terminal conflict refuses recovery instead of silently rewriting proof.
  reconcileChain(chainTransactions, { preserve = [], repairTerminal = false } = {}) {
    const chain = new Map();
    for (const item of chainTransactions) {
      assertTxId(item.txId);
      chain.set(item.txId, item);
    }
    const preserved = new Set();
    for (const txId of preserve) {
      assertTxId(txId);
      preserved.add(txId);
    }
    const preview = new Map(this.#entries);
    const prepared = [];
    for (const [txId, item] of chain) {
      const current = preview.get(txId)?.state ?? null;
      if (current !== null && TERMINAL_STATES.has(current) && current !== "Committed") {
        // A transaction that expired (or was rejected) locally can still be committed by quorum.
        // Repair that stale terminal state during sync adoption so the committed chain wins.
        if (repairTerminal && (current === "Rejected" || current === "Expired")) {
          preview.delete(txId);
          continue;
        }
        const error = new Error(`terminal state ${current} conflicts with committed chain`);
        error.code = "TX_LOG_CHAIN_MISMATCH";
        throw error;
      }
      if (current === "Committed") continue;
      const start = current === null ? 0 : FORWARD_PATH.indexOf(current);
      if (start < 0) {
        const error = new Error(`state ${current} cannot reach Committed`);
        error.code = "TX_LOG_CHAIN_MISMATCH";
        throw error;
      }
      for (let i = current === null ? 0 : start + 1; i < FORWARD_PATH.length; i++) {
        const state = FORWARD_PATH[i];
        prepared.push(this.#previewTransition(preview, txId, state, {
          reasonCode: state === "Committed" ? "TX_RECOVERY_COMMITTED" : "TX_RECOVERY_FORWARD",
          height: state === "Committed" ? item.height : null,
          blockHash: state === "Committed" ? item.blockHash : null,
        }));
      }
    }
    for (const [txId, entry] of [...preview]) {
      if (chain.has(txId) || TERMINAL_STATES.has(entry.state)) continue;
      if (preserved.has(txId) && (entry.state === "Queued" || entry.state === "Selected")) continue;
      prepared.push(this.#previewTransition(preview, txId, "Expired", {
        reasonCode: "TX_RECOVERY_NOT_COMMITTED",
      }));
    }
    for (const [txId, entry] of preview) {
      if (entry.state === "Committed" && !chain.has(txId)) {
        const error = new Error("committed transaction is absent from the restored chain");
        error.code = "TX_LOG_CHAIN_MISMATCH";
        throw error;
      }
    }
    if (this.#log !== null && prepared.length > 0) this.#log.appendMany(prepared);
    this.#entries = preview;
    return { recovered: prepared.length, committed: chain.size };
  }

  #publicStatus(entry) {
    return {
      txId: entry.txId,
      state: entry.state,
      reasonCode: entry.reasonCode,
      height: entry.height,
      blockHash: entry.blockHash,
      confirmations: entry.confirmations,
      updatedAt: entry.updatedAt,
    };
  }

  status(txId) {
    const entry = this.#entries.get(txId);
    if (entry === undefined) {
      return {
        txId,
        state: "UNKNOWN",
        reasonCode: null,
        height: null,
        blockHash: null,
        confirmations: 0,
        updatedAt: this.#updatedAt(),
      };
    }
    return this.#publicStatus(entry);
  }
}

export { TxLifecycle as TransactionLifecycle };
export { TxLifecycle as TxLifecycleV2 };
