// Per-peer, per-message-type rate limiting and timeout budget for P2P traffic.

export const DEFAULT_RATE_PER_SEC = 200;
export const DEFAULT_RATE_BURST = 400;
export const DEFAULT_PEER_TIMEOUT_MS = 3000;
export const DEFAULT_MESSAGE_TIMEOUT_MS = 5000;

function fail(code) {
  const error = new TypeError(code);
  error.code = code;
  throw error;
}

export class P2PRateLimiter {
  constructor({ ratePerSec = DEFAULT_RATE_PER_SEC, burst = DEFAULT_RATE_BURST, maxBuckets = 10_000, now = null } = {}) {
    if (!Number.isSafeInteger(ratePerSec) || ratePerSec < 1) fail("P2P_RATE_LIMIT_CONFIG_INVALID");
    if (!Number.isSafeInteger(burst) || burst < 1) fail("P2P_RATE_LIMIT_CONFIG_INVALID");
    if (!Number.isSafeInteger(maxBuckets) || maxBuckets < 1) fail("P2P_RATE_LIMIT_CONFIG_INVALID");
    this.ratePerSec = ratePerSec;
    this.burst = burst;
    this.maxBuckets = maxBuckets;
    this.buckets = new Map();
    this.lastNow = 0;
    this._now = typeof now === "function" ? now : null;
  }

  #now() {
    const n = this._now ? this._now() : Date.now();
    if (n < this.lastNow) return this.lastNow;
    this.lastNow = n;
    return n;
  }

  allow(key) {
    if (typeof key !== "string" || key.length === 0) fail("P2P_RATE_LIMIT_KEY_INVALID");
    const now = this.#now();
    let b = this.buckets.get(key);
    if (!b) {
      while (this.buckets.size >= this.maxBuckets) {
        const oldest = this.buckets.entries().next().value;
        if (!oldest || now - oldest[1].at <= 60_000) return false;
        this.buckets.delete(oldest[0]);
      }
      b = { tokens: this.burst, at: now };
    } else {
      b.tokens = Math.min(this.burst, b.tokens + ((now - b.at) * this.ratePerSec) / 1000);
      b.at = now;
      this.buckets.delete(key);
    }
    if (b.tokens < 1) {
      this.buckets.set(key, b);
      return false;
    }
    b.tokens -= 1;
    this.buckets.set(key, b);
    return true;
  }

  reset() { this.buckets.clear(); }
}

export function createP2PRateLimiter(options = {}) {
  return new P2PRateLimiter(options);
}

export function peerRateLimitKey(peerId, messageType) {
  if (typeof peerId !== "string" || peerId.length === 0) fail("P2P_RATE_LIMIT_KEY_INVALID");
  if (typeof messageType !== "string" || messageType.length === 0) fail("P2P_RATE_LIMIT_KEY_INVALID");
  return `${peerId}|${messageType}`;
}

export function assertTimeoutBudget(startMs, timeoutMs, nowMs = Date.now()) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) fail("P2P_TIMEOUT_INVALID");
  if (!Number.isSafeInteger(startMs) || startMs < 0) fail("P2P_TIMEOUT_INVALID");
  if (nowMs - startMs > timeoutMs) fail("P2P_TIMEOUT_EXCEEDED");
  return true;
}

export const P2P_TIMEOUTS = Object.freeze({
  peer: DEFAULT_PEER_TIMEOUT_MS,
  message: DEFAULT_MESSAGE_TIMEOUT_MS,
});
