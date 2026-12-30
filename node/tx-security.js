import { txId } from "../chain/core.js";

export class TxSecurityError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.name = "TxSecurityError";
    this.code = code;
  }
}

const fail = (code, message) => { throw new TxSecurityError(code, message ?? code); };

export function canonicalTxId(tx) {
  try { return txId(tx); } catch { return null; }
}

export function validateChainId(tx, expectedChainId) {
  if (!tx || typeof tx !== "object") fail("BAD_TX", "transaction must be an object");
  if (typeof tx.chainId !== "string" || tx.chainId.length === 0) fail("BAD_TX", "chainId is required");
  if (expectedChainId !== undefined && tx.chainId !== expectedChainId) fail("TX_CHAIN_ID_MISMATCH", "transaction chainId does not match");
}

export function validateProtocolVersion(tx, expectedProtocolVersion) {
  if (tx.protocolVersion !== undefined && expectedProtocolVersion !== undefined && tx.protocolVersion !== expectedProtocolVersion) {
    fail("TX_PROTOCOL_VERSION_MISMATCH", "protocol version does not match");
  }
}

export function validateNonce(expectedNonce, actualNonce) {
  if (expectedNonce !== undefined && actualNonce !== expectedNonce) {
    fail("TX_NONCE_MISMATCH", "nonce does not match expected value");
  }
}

function normalizeMaxEntries(value) {
  if (!Number.isFinite(value) || value <= 0) return Infinity;
  return Math.floor(value);
}

function normalizeTtl(value) {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return value;
}

export class TxReplayGuard {
  constructor(options = {}) {
    const opts = (options && typeof options === "object" && !Array.isArray(options)) ? options : {};
    this.maxEntries = normalizeMaxEntries(opts.maxEntries ?? opts.maxSize ?? opts.capacity ?? opts.limit);
    this.ttlMs = normalizeTtl(opts.ttlMs ?? opts.ttl ?? opts.ttlMilliseconds ?? opts.expiryMs);
    // Durable ids survive cache eviction and TTL expiry. They are removed only by unmark/clear.
    this.durable = new Set();
    this.entries = new Map();
    const resolver = opts.isDurable ?? opts.durableResolver ?? opts.resolveDurable ?? opts.resolver ?? null;
    this.durableResolver = typeof resolver === "function" ? resolver : null;
  }

  key(chainId, id) { return String(chainId) + ":" + String(id); }

  #now() { return Date.now(); }

  #resolver(chainId, id, options = {}) {
    const candidates = [];
    if (typeof options.isDurable === "function") candidates.push(options.isDurable);
    if (typeof options.durableResolver === "function") candidates.push(options.durableResolver);
    if (typeof options.resolveDurable === "function") candidates.push(options.resolveDurable);
    if (this.durableResolver) candidates.push(this.durableResolver);
    for (const fn of candidates) {
      try {
        if (fn(chainId, id)) return true;
      } catch {
        // Fail closed: an unreadable durable state is treated as present.
        return true;
      }
    }
    return false;
  }

  #expired(entry) {
    return entry.expiresAt !== Infinity && entry.expiresAt <= this.#now();
  }

  #refresh(key, entry) {
    this.entries.delete(key);
    this.entries.set(key, entry);
  }

  has(chainId, id, options = {}) {
    const key = this.key(chainId, id);
    const entry = this.entries.get(key);
    if (entry) {
      if (this.#expired(entry)) {
        this.entries.delete(key);
      } else {
        this.#refresh(key, entry);
        return true;
      }
    }
    if (this.durable.has(key)) return true;
    return this.#resolver(chainId, id, options);
  }

  check(chainId, id, options = {}) {
    const key = this.key(chainId, id);
    const entry = this.entries.get(key);
    if (entry) {
      if (this.#expired(entry)) {
        this.entries.delete(key);
      } else {
        this.#refresh(key, entry);
        fail("TX_REPLAY", "transaction already processed");
      }
    }
    if (this.durable.has(key)) fail("TX_REPLAY", "transaction already processed");
    if (this.#resolver(chainId, id, options)) fail("TX_REPLAY", "transaction already processed");
  }

  mark(chainId, id, options = {}) {
    const key = this.key(chainId, id);
    const ttl = Number.isFinite(options?.ttlMs) && options.ttlMs > 0 ? options.ttlMs : this.ttlMs;
    const expiresAt = ttl > 0 ? this.#now() + ttl : Infinity;
    const durableFlag = options?.durable === true || options?.persistent === true || options?.settled === true;
    const existing = this.entries.get(key);
    if (existing) {
      existing.expiresAt = expiresAt;
      existing.durable = existing.durable || durableFlag;
      if (durableFlag) this.durable.add(key);
      this.#refresh(key, existing);
      return;
    }
    // Evict before inserting. Prefer non-durable entries so durable ids survive pressure.
    if (Number.isFinite(this.maxEntries) && this.entries.size >= this.maxEntries) {
      let victim = null;
      for (const [candidate, value] of this.entries) {
        if (!value?.durable) { victim = candidate; break; }
      }
      if (victim === null) {
        const first = this.entries.keys().next();
        victim = first.done ? null : first.value;
      }
      if (victim !== null) this.entries.delete(victim);
    }
    this.entries.set(key, { expiresAt, durable: durableFlag });
    if (durableFlag) this.durable.add(key);
  }

  markDurable(chainId, id) { this.mark(chainId, id, { durable: true }); }

  isDurable(chainId, id) { return this.durable.has(this.key(chainId, id)) || this.#resolver(chainId, id); }

  unmark(chainId, id) {
    const key = this.key(chainId, id);
    this.entries.delete(key);
    this.durable.delete(key);
  }

  clear() {
    this.entries.clear();
    this.durable.clear();
  }
}

export async function acceptTransaction(options) {
  const { tx, expectedChainId, expectedProtocolVersion, expectedNonce, replayGuard, apply } = options ?? {};
  const id = canonicalTxId(tx);
  if (!id) fail("BAD_TX", "cannot compute transaction id");
  // Validate everything before any state change.
  validateChainId(tx, expectedChainId);
  validateProtocolVersion(tx, expectedProtocolVersion);
  validateNonce(expectedNonce, tx?.nonce);
  if (replayGuard) replayGuard.check(expectedChainId ?? tx.chainId, id);
  // Atomic apply: if apply throws, no mark.
  let result;
  if (typeof apply === "function") result = await apply();
  if (replayGuard) replayGuard.mark(expectedChainId ?? tx.chainId, id);
  return { txId: id, result };
}
