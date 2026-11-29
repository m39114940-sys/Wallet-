// Block size limits. A block is refused when it carries more transactions or more bytes than the chain
// allows. The limits are supplied by the chain configuration and are never defaulted here: the capacity
// values are an open owner decision (see docs/owner-decisions.md), so this module adopts no number.
//
// Bytes are measured on a canonical encoding (sorted keys, no whitespace) so every node computes the same
// size for the same block, regardless of the key order a peer happened to send.

export class BlockLimitError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "BlockLimitError";
    this.code = code;
  }
}

const isCount = (n) => Number.isSafeInteger(n) && n > 0;

// Validates the shape of a limits object. Throws on anything that is not two positive integers.
export function validateBlockLimits(limits) {
  if (limits === null || typeof limits !== "object") {
    throw new BlockLimitError("BAD_LIMITS", "حدود الكتلة يجب أن تكون كائناً.");
  }
  if (!isCount(limits.maxTxs)) {
    throw new BlockLimitError("BAD_LIMITS", "الحد الأقصى لعدد المعاملات يجب أن يكون عدداً صحيحاً موجباً.");
  }
  if (!isCount(limits.maxBytes)) {
    throw new BlockLimitError("BAD_LIMITS", "الحد الأقصى لحجم الكتلة يجب أن يكون عدداً صحيحاً موجباً.");
  }
  return { maxTxs: limits.maxTxs, maxBytes: limits.maxBytes };
}

// Stable JSON with sorted keys. Mirrors the ordering used by the chain's canonical encoding.
function stable(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(stable).join(",") + "]";
  const keys = Object.keys(value).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + stable(value[k])).join(",") + "}";
}

// Size in bytes of the transaction list as it is encoded on the wire.
export function txsByteSize(txs) {
  return Buffer.byteLength(stable(txs), "utf8");
}

// Throws BlockLimitError when the block exceeds the limits. A null or undefined limits object means the
// chain has not enabled block limits, and the block is accepted unchanged.
export function checkBlockLimits(block, limits) {
  if (limits === undefined || limits === null) return;
  const { maxTxs, maxBytes } = validateBlockLimits(limits);
  if (!Array.isArray(block.txs)) {
    throw new BlockLimitError("BAD_BLOCK", "قائمة المعاملات مفقودة.");
  }
  if (block.txs.length > maxTxs) {
    throw new BlockLimitError("TOO_MANY_TXS", `الكتلة تحتوي ${block.txs.length} معاملة، والحد ${maxTxs}.`);
  }
  const bytes = txsByteSize(block.txs);
  if (bytes > maxBytes) {
    throw new BlockLimitError("TOO_LARGE", `حجم الكتلة ${bytes} بايت، والحد ${maxBytes}.`);
  }
}
