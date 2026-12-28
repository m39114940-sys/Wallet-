// PIECE 22: bounded idempotent buffer for lost and late consensus messages.
//
// This is an isolated pure state machine. It is not wired into ChainNode or
// gossip. It deduplicates votes, proposals and blocks, buffers messages that
// arrive before a missing earlier height, refuses work when the buffer is full,
// and refuses a second conflicting finalization at the same height.

export const MESSAGE_BUFFER_VERSION = "piece22-message-buffer-v1";
export const MESSAGE_KINDS = Object.freeze(["vote", "proposal", "block"]);

export const MESSAGE_BUFFER_CODES = Object.freeze({
  policyInvalid: "MESSAGE_BUFFER_POLICY_INVALID",
  messageInvalid: "MESSAGE_INVALID",
  bufferFull: "MESSAGE_BUFFER_FULL",
  tooFarAhead: "MESSAGE_TOO_FAR_AHEAD",
  doubleFinalization: "MESSAGE_DOUBLE_FINALIZATION",
  finalizeNotApplied: "MESSAGE_FINALIZE_NOT_APPLIED",
  late: "MESSAGE_LATE",
  duplicate: "MESSAGE_DUPLICATE",
});

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function isInt(value, min, max = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

export function normalizeMessageBufferPolicy(options = {}) {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    fail(MESSAGE_BUFFER_CODES.policyInvalid);
  }
  const policy = {
    maxBuffered: options.maxBuffered ?? 64,
    maxAhead: options.maxAhead ?? 16,
    maxSeen: options.maxSeen ?? 256,
    maxFinalized: options.maxFinalized ?? 128,
    startHeight: options.startHeight ?? 1,
  };
  if (!isInt(policy.maxBuffered, 1, 100_000) ||
      !isInt(policy.maxAhead, 0, 10_000) ||
      !isInt(policy.maxSeen, 1, 1_000_000) ||
      !isInt(policy.maxFinalized, 1, 1_000_000) ||
      !isInt(policy.startHeight, 1, Number.MAX_SAFE_INTEGER)) {
    fail(MESSAGE_BUFFER_CODES.policyInvalid);
  }
  return Object.freeze(policy);
}

function validateMessage(message) {
  if (message === null || typeof message !== "object" || Array.isArray(message)) {
    fail(MESSAGE_BUFFER_CODES.messageInvalid);
  }
  if (!MESSAGE_KINDS.includes(message.kind)) fail(MESSAGE_BUFFER_CODES.messageInvalid);
  if (!isInt(message.height, 1)) fail(MESSAGE_BUFFER_CODES.messageInvalid);
  if (!isInt(message.round, 0)) fail(MESSAGE_BUFFER_CODES.messageInvalid);
  if (typeof message.id !== "string" || message.id.trim().length === 0 || message.id.length > 256) {
    fail(MESSAGE_BUFFER_CODES.messageInvalid);
  }
  if (message.epoch !== undefined && !isInt(message.epoch, 0)) {
    fail(MESSAGE_BUFFER_CODES.messageInvalid);
  }
}

function kindRank(kind) {
  return MESSAGE_KINDS.indexOf(kind);
}

export class FaultMessageBuffer {
  #policy;
  #nextHeight;
  #seen = new Map();
  #pending = new Map(); // height -> Map(key -> message)
  #pendingCount = 0;
  #finalized = new Map(); // height -> hash, insertion ordered
  #applied = 0;
  #onApply;

  constructor(options = {}, { onApply = null } = {}) {
    this.#policy = normalizeMessageBufferPolicy(options);
    if (onApply !== null && typeof onApply !== "function") {
      fail(MESSAGE_BUFFER_CODES.policyInvalid);
    }
    this.#onApply = onApply;
    this.#nextHeight = this.#policy.startHeight;
  }

  get policy() {
    return this.#policy;
  }

  get nextHeight() {
    return this.#nextHeight;
  }

  #remember(key) {
    this.#seen.set(key, true);
    while (this.#seen.size > this.#policy.maxSeen) {
      const oldest = this.#seen.keys().next().value;
      this.#seen.delete(oldest);
    }
  }

  #applyMessage(message) {
    if (typeof this.#onApply === "function") this.#onApply(message);
    this.#applied += 1;
    return message;
  }

  #drain() {
    const applied = [];
    for (;;) {
      const bucket = this.#pending.get(this.#nextHeight);
      if (!bucket || bucket.size === 0) break;
      const messages = [...bucket.values()].sort((a, b) =>
        a.round - b.round || kindRank(a.kind) - kindRank(b.kind) || a.id.localeCompare(b.id));
      this.#pending.delete(this.#nextHeight);
      this.#pendingCount -= messages.length;
      for (const message of messages) applied.push(this.#applyMessage(message));
      this.#nextHeight += 1;
    }
    return applied;
  }

  // Accept one message. Duplicate messages are ignored. A message ahead of the
  // next expected height is buffered up to the configured limit. A full buffer
  // fails closed with MESSAGE_BUFFER_FULL. When the missing height arrives, all
  // buffered messages drain in deterministic order.
  accept(message) {
    validateMessage(message);
    const key = `${message.kind}|${message.height}|${message.round}|${message.id}`;
    if (message.height < this.#nextHeight) {
      if (this.#seen.has(key)) {
        return Object.freeze({ status: "duplicate", code: MESSAGE_BUFFER_CODES.duplicate, applied: Object.freeze([]) });
      }
      return Object.freeze({ status: "late", code: MESSAGE_BUFFER_CODES.late, applied: Object.freeze([]) });
    }
    if (this.#seen.has(key)) {
      return Object.freeze({ status: "duplicate", code: MESSAGE_BUFFER_CODES.duplicate, applied: Object.freeze([]) });
    }
    if (message.height > this.#nextHeight + this.#policy.maxAhead) {
      fail(MESSAGE_BUFFER_CODES.tooFarAhead);
    }
    const buffered = message.height > this.#nextHeight;
    if (buffered) {
      const exists = this.#pending.get(message.height)?.has(key);
      if (!exists && this.#pendingCount >= this.#policy.maxBuffered) {
        fail(MESSAGE_BUFFER_CODES.bufferFull);
      }
    }
    this.#remember(key);
    if (buffered) {
      if (!this.#pending.has(message.height)) this.#pending.set(message.height, new Map());
      this.#pending.get(message.height).set(key, Object.freeze({ ...message }));
      this.#pendingCount += 1;
      return Object.freeze({ status: "buffered", code: null, applied: Object.freeze([]) });
    }
    const applied = [];
    applied.push(this.#applyMessage(Object.freeze({ ...message })));
    if (message.height === this.#nextHeight) this.#nextHeight += 1;
    applied.push(...this.#drain());
    return Object.freeze({ status: "applied", code: null, applied: Object.freeze(applied) });
  }

  // Record a finalization. Same height and hash is idempotent. A second,
  // different hash at the same height is refused with MESSAGE_DOUBLE_FINALIZATION.
  finalize({ height, hash } = {}) {
    if (!isInt(height, 1) || typeof hash !== "string" || hash.trim().length === 0 || hash.length > 256) {
      fail(MESSAGE_BUFFER_CODES.messageInvalid);
    }
    if (height >= this.#nextHeight) fail(MESSAGE_BUFFER_CODES.finalizeNotApplied);
    if (this.#finalized.has(height)) {
      if (this.#finalized.get(height) === hash) {
        return Object.freeze({ finalized: true, duplicate: true, height, hash });
      }
      fail(MESSAGE_BUFFER_CODES.doubleFinalization);
    }
    this.#finalized.set(height, hash);
    while (this.#finalized.size > this.#policy.maxFinalized) {
      const oldest = this.#finalized.keys().next().value;
      this.#finalized.delete(oldest);
    }
    return Object.freeze({ finalized: true, duplicate: false, height, hash });
  }

  finalizedHash(height) {
    return this.#finalized.get(height) ?? null;
  }

  stats() {
    return Object.freeze({
      version: MESSAGE_BUFFER_VERSION,
      nextHeight: this.#nextHeight,
      pending: this.#pendingCount,
      seen: this.#seen.size,
      applied: this.#applied,
      finalized: this.#finalized.size,
    });
  }
}
