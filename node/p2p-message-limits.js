// Size limits for P2P messages. Large messages are rejected before any
// allocation or parsing of the body.

export const DEFAULT_MAX_MESSAGE_BYTES = 1_000_000;
export const MAX_HANDSHAKE_BYTES = 64 * 1024;
export const MAX_BLOCK_BYTES = 4_000_000;
export const MAX_SYNC_BYTES = 64_000_000;
export const MAX_RPC_BYTES = 1_000_000;
export const MAX_TX_BYTES = 256 * 1024;

function fail(code) {
  const error = new TypeError(code);
  error.code = code;
  throw error;
}

export function messageSizeLimitFor(family) {
  switch (family) {
    case "handshake": return MAX_HANDSHAKE_BYTES;
    case "block": return MAX_BLOCK_BYTES;
    case "sync": return MAX_SYNC_BYTES;
    case "rpc": return MAX_RPC_BYTES;
    case "transaction": return MAX_TX_BYTES;
    default: return DEFAULT_MAX_MESSAGE_BYTES;
  }
}

export function assertMessageSize(bytes, limit = DEFAULT_MAX_MESSAGE_BYTES) {
  if (!Number.isSafeInteger(limit) || limit < 1) fail("P2P_MESSAGE_LIMIT_INVALID");
  if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0) fail("P2P_MESSAGE_SIZE_INVALID");
  if (bytes > limit) fail("P2P_MESSAGE_TOO_LARGE");
  return true;
}

export function checkMessageSize(body, limit = DEFAULT_MAX_MESSAGE_BYTES) {
  const size = typeof body === "string" ? Buffer.byteLength(body, "utf8")
    : body instanceof Uint8Array || Buffer.isBuffer(body) ? body.byteLength
    : typeof body === "object" && body !== null ? Buffer.byteLength(JSON.stringify(body), "utf8")
    : 0;
  assertMessageSize(size, limit);
  return size;
}

export function rejectLargeMessage(body, limit = DEFAULT_MAX_MESSAGE_BYTES) {
  return checkMessageSize(body, limit);
}

export const P2P_MESSAGE_LIMITS = Object.freeze({
  default: DEFAULT_MAX_MESSAGE_BYTES,
  handshake: MAX_HANDSHAKE_BYTES,
  block: MAX_BLOCK_BYTES,
  sync: MAX_SYNC_BYTES,
  rpc: MAX_RPC_BYTES,
  transaction: MAX_TX_BYTES,
});