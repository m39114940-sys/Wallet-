// Optional per-chain limits for complete canonical block payloads.
// No default is selected: enabling limits requires explicit Genesis values.

export class BlockLimitError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "BlockLimitError";
    this.code = code;
  }
}

const isPositiveSafeInteger = (value) => Number.isSafeInteger(value) && value > 0;

export function validateBlockLimits(limits) {
  if (limits === null || typeof limits !== "object" || Array.isArray(limits)) {
    throw new BlockLimitError("BAD_LIMITS", "حدود الكتلة يجب أن تكون كائناً.");
  }
  if (Object.keys(limits).sort().join(",") !== "maxBytes,maxTxs") {
    throw new BlockLimitError("BAD_LIMITS", "حدود الكتلة تحتوي على حقول غير معروفة.");
  }
  if (!isPositiveSafeInteger(limits.maxTxs)) {
    throw new BlockLimitError("BAD_LIMITS", "الحد الأقصى لعدد المعاملات يجب أن يكون عدداً صحيحاً موجباً.");
  }
  if (!isPositiveSafeInteger(limits.maxBytes)) {
    throw new BlockLimitError("BAD_LIMITS", "الحد الأقصى لحجم الكتلة يجب أن يكون عدداً صحيحاً موجباً.");
  }
  return { maxTxs: limits.maxTxs, maxBytes: limits.maxBytes };
}

function stable(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(stable).join(",") + "]";
  const keys = Object.keys(value).sort();
  return "{" + keys.map((key) => JSON.stringify(key) + ":" + stable(value[key])).join(",") + "}";
}

export function canonicalByteSize(value) {
  return Buffer.byteLength(stable(value), "utf8");
}

export function checkBlockLimits(block, limits) {
  if (limits === undefined || limits === null) return;
  const { maxTxs, maxBytes } = validateBlockLimits(limits);
  if (!Array.isArray(block?.txs)) {
    throw new BlockLimitError("BAD_BLOCK", "قائمة المعاملات مفقودة.");
  }
  if (block.txs.length > maxTxs) {
    throw new BlockLimitError("TOO_MANY_TXS", `الكتلة تحتوي ${block.txs.length} معاملة، والحد ${maxTxs}.`);
  }
  const bytes = canonicalByteSize(block);
  if (bytes > maxBytes) {
    throw new BlockLimitError("TOO_LARGE", `حجم الكتلة ${bytes} بايت، والحد ${maxBytes}.`);
  }
}
