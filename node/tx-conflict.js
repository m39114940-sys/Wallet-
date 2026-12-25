import { txId as computeTxId } from "../chain/core.js";

// Conflicting transaction detection for B17.
// Two transactions that spend the same input cannot both land. The first one to be
// admitted or committed wins; the other is rejected with TX_CONFLICT_DOUBLE_SPEND.

export class TxConflictError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "TxConflictError";
    this.code = code;
  }
}
const fail = (code, message) => { throw new TxConflictError(code, message); };

const INPUT_KEYS = ["inputs", "input", "spends", "spend", "utxos", "outpoints", "outpoint"];

function idOf(tx) {
  if (typeof tx === "string") return tx;
  if (!tx || typeof tx !== "object" || Array.isArray(tx)) return null;
  if (typeof tx.txId === "string") return tx.txId;
  if (typeof tx.id === "string") return tx.id;
  if (typeof tx.hash === "string") return tx.hash;
  try { const computed = computeTxId(tx); if (typeof computed === "string") return computed; } catch { /* ignore */ }
  return null;
}

function normalizeInputs(tx) {
  if (!tx || typeof tx !== "object" || Array.isArray(tx)) return [];
  for (const key of INPUT_KEYS) {
    const value = tx[key];
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) return value.map((v) => String(v));
    return [String(value)];
  }
  // Fallback: a from+nonce pair is treated as a spend key for replay-style conflicts.
  if (typeof tx.from === "string" && tx.nonce !== undefined && tx.nonce !== null) {
    return [`${tx.from}:${tx.nonce}`];
  }
  return [];
}

export class TxConflictTracker {
  constructor() {
    this.inputOwners = new Map(); // input -> txId
    this.txInputs = new Map();    // txId -> inputs[]
  }

  inputsOf(tx) { return normalizeInputs(tx); }

  idOf(tx) { return idOf(tx); }

  conflictOf(tx) {
    const txId = idOf(tx);
    const inputs = normalizeInputs(tx);
    for (const input of inputs) {
      const owner = this.inputOwners.get(input);
      if (owner !== undefined && owner !== txId) return { input, conflictWith: owner };
    }
    return null;
  }

  admit(tx) {
    const txId = idOf(tx);
    if (typeof txId !== "string" || txId.length === 0) return true; // nothing to track
    const inputs = normalizeInputs(tx);
    const conflict = this.conflictOf(tx);
    if (conflict) fail("TX_CONFLICT_DOUBLE_SPEND", `Input ${conflict.input} already spent by ${conflict.conflictWith}.`);
    if (!this.txInputs.has(txId)) {
      this.txInputs.set(txId, [...inputs]);
      for (const input of inputs) {
        if (!this.inputOwners.has(input)) this.inputOwners.set(input, txId);
      }
    }
    return true;
  }

  commitBlock(block) {
    if (!block || !Array.isArray(block.txs)) return { accepted: [], rejected: [] };
    const accepted = [];
    const rejected = [];
    for (const tx of block.txs) {
      const txId = idOf(tx) || (typeof tx === "string" ? tx : null);
      if (typeof txId !== "string") { accepted.push(txId); continue; }
      const conflict = this.conflictOf(tx);
      if (conflict) {
        rejected.push({ txId, ...conflict });
        continue;
      }
      this.admit(tx);
      accepted.push(txId);
    }
    return { accepted, rejected };
  }

  releaseBlock(block) {
    if (!block || !Array.isArray(block.txs)) return;
    for (const tx of block.txs) {
      const txId = idOf(tx);
      const inputs = this.txInputs.get(txId) || normalizeInputs(tx);
      this.txInputs.delete(txId);
      for (const input of inputs) {
        if (this.inputOwners.get(input) === txId) this.inputOwners.delete(input);
      }
    }
  }

  hasConflict(a, b) {
    const inputsA = new Set(normalizeInputs(a));
    return normalizeInputs(b).some((input) => inputsA.has(input));
  }
}

// Aliases.
export const DoubleSpendTracker = TxConflictTracker;
export const TxConflictDetector = TxConflictTracker;
export const DoubleSpendDetector = TxConflictTracker;
export const TX_CONFLICT_DOUBLE_SPEND = "TX_CONFLICT_DOUBLE_SPEND";
