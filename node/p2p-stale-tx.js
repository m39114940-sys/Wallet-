// Stale transaction guard: reject transactions whose round or parent block no
// longer matches the current chain tip. Applied where the path supports it.

function fail(code) {
  const error = new TypeError(code);
  error.code = code;
  throw error;
}

export function isStaleTransaction(tx, context = {}) {
  if (!tx || typeof tx !== "object" || Array.isArray(tx)) fail("P2P_STALE_TX_INPUT_INVALID");
  const { round, parentHash, blockHeight } = tx;
  const { currentRound, currentParentHash, currentHeight } = context;
  if (currentRound !== undefined && round !== undefined && round !== currentRound) return true;
  if (currentParentHash !== undefined && parentHash !== undefined && parentHash !== currentParentHash) return true;
  if (currentHeight !== undefined && blockHeight !== undefined && blockHeight < currentHeight) return true;
  return false;
}

export function assertFreshTransaction(tx, context = {}) {
  if (isStaleTransaction(tx, context)) fail("P2P_STALE_TRANSACTION_REJECTED");
  return true;
}

export function staleTransactionReason(tx, context = {}) {
  if (!isStaleTransaction(tx, context)) return null;
  const { round, parentHash, blockHeight } = tx;
  const { currentRound, currentParentHash, currentHeight } = context;
  if (currentRound !== undefined && round !== undefined && round !== currentRound) return "round-changed";
  if (currentParentHash !== undefined && parentHash !== undefined && parentHash !== currentParentHash) return "parent-changed";
  if (currentHeight !== undefined && blockHeight !== undefined && blockHeight < currentHeight) return "height-regressed";
  return "stale";
}

export const STALE_TX_REJECTION_CODE = "P2P_STALE_TRANSACTION_REJECTED";
