// Transaction lifecycle tracking for SNN transactions.
// States: PENDING -> INCLUDED -> FINALIZED; on reorg: INCLUDED/FINALIZED -> PENDING (if still pending) or DROPPED.

import { txId as computeTxId } from "../chain/core.js";

function now() {
  return Date.now();
}

function idOf(item) {
  if (typeof item === "string") return item;
  if (item === null || typeof item !== "object") return null;
  if (typeof item.txId === "string") return item.txId;
  if (typeof item.id === "string") return item.id;
  try { return computeTxId(item); } catch { return null; }
}

function blockTxs(block) {
  if (!block || !Array.isArray(block.txs)) return [];
  return block.txs.map(idOf).filter((id) => typeof id === "string");
}

export class LegacyTxLifecycle {
  constructor({ maxEntries = 10_000 } = {}) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
      throw new TypeError("maxEntries must be a positive safe integer");
    }
    this.maxEntries = maxEntries;
    this.entries = new Map();
    this.pending = new Set();
  }

  trackAccepted(txId, { height = null, holdAmount = 0n } = {}) {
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
      holdAmount,
      updatedAt: now(),
    });
  }

  // A pending entry that can no longer apply (nonce used, balance gone) never becomes a block.
  dropPending(txId) {
    const entry = this.entries.get(txId);
    if (!entry || entry.state !== "PENDING") return;
    this.pending.delete(txId);
    this.entries.set(txId, { ...entry, state: "DROPPED", updatedAt: now() });
  }

  onBlockCommitted(block) {
    if (!block) return;
    const height = Number.isInteger(block.height) ? block.height : null;
    const hash = typeof block.hash === "string" ? block.hash : null;
    for (const id of blockTxs(block)) {
      if (this.entries.size >= this.maxEntries && !this.entries.has(id)) {
        const oldest = this.entries.keys().next().value;
        if (oldest !== undefined) { this.entries.delete(oldest); this.pending.delete(oldest); }
      }
      this.pending.delete(id);
      this.entries.set(id, {
        txId: id,
        state: "INCLUDED",
        height: height,
        blockHash: hash,
        confirmations: 1,
        updatedAt: now(),
      });
    }
  }

  onReorg({ removedBlocks = [], addedBlocks = [] } = {}) {
    // Process added blocks first: their transactions are included.
    for (const block of addedBlocks || []) {
      this.onBlockCommitted(block);
    }
    // Then handle removed blocks: revert included/finalized transactions.
    const addedIds = new Set();
    for (const block of addedBlocks || []) {
      for (const id of blockTxs(block)) addedIds.add(id);
    }
    for (const block of removedBlocks || []) {
      for (const id of blockTxs(block)) {
        if (addedIds.has(id)) continue;
        const entry = this.entries.get(id);
        if (!entry) continue;
        if (entry.state !== "INCLUDED" && entry.state !== "FINALIZED") continue;
        if (this.pending.has(id)) {
          this.entries.set(id, {
            txId: id,
            state: "PENDING",
            height: entry.height,
            blockHash: null,
            confirmations: 0,
            updatedAt: now(),
          });
        } else {
          this.entries.set(id, {
            txId: id,
            state: "DROPPED",
            height: entry.height,
            blockHash: null,
            confirmations: 0,
            updatedAt: now(),
          });
        }
      }
    }
  }

  onBlockFinalized(height) {
    if (!Number.isInteger(height)) return;
    for (const [id, entry] of this.entries) {
      if (entry.state === "INCLUDED" && Number.isInteger(entry.height) && entry.height <= height) {
        this.entries.set(id, {
          ...entry,
          state: "FINALIZED",
          confirmations: Math.max(1, height - entry.height + 1),
          updatedAt: now(),
        });
      }
    }
  }

  status(txId) {
    const entry = this.entries.get(txId);
    if (!entry) {
      return {
        txId,
        state: "UNKNOWN",
        height: null,
        blockHash: null,
        confirmations: 0,
        updatedAt: now(),
      };
    }
    return { ...entry };
  }
}

export { LegacyTxLifecycle as TxLifecycle };
