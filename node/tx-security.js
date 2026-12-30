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

export class TxReplayGuard {
  constructor() { this.seen = new Set(); }
  key(chainId, id) { return String(chainId) + ":" + String(id); }
  has(chainId, id) { return this.seen.has(this.key(chainId, id)); }
  check(chainId, id) {
    if (this.has(chainId, id)) fail("TX_REPLAY", "transaction already processed");
  }
  mark(chainId, id) { this.seen.add(this.key(chainId, id)); }
  unmark(chainId, id) { this.seen.delete(this.key(chainId, id)); }
  clear() { this.seen.clear(); }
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
