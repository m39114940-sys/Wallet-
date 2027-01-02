// Shared P2P abuse limits: one validated config object, bounded queues, and
// per-peer/global connection and outstanding-request accounting.
//
// Every limit is always active. An operator can raise a limit only up to the
// hard upper bound in P2P_ABUSE_LIMIT_BOUNDS; no value disables protection.
// Rejections use stable reason codes and are logged by the owning server.

export const P2P_ABUSE_LIMIT_DEFAULTS = Object.freeze({
  maxMessageBytes: 1_000_000,
  maxPerConnectionRatePerSec: 200,
  maxPerConnectionBurst: 400,
  maxPerPeerRatePerSec: 200,
  maxPerPeerBurst: 400,
  maxPerPubkeyRatePerSec: 20,
  maxPerPubkeyBurst: 40,
  maxRateBuckets: 10_000,
  maxConnectionsPerPeer: 64,
  maxConnectionsGlobal: 512,
  maxOutstandingRequestsPerPeer: 16,
  maxOutstandingRequestsTotal: 128,
  maxConcurrentRequests: 64,
  maxQueueLength: 64,
  maxHeaderBytes: 16 * 1024,
  headersTimeoutMs: 10_000,
  requestTimeoutMs: 15_000,
  keepAliveTimeoutMs: 5_000,
  maxRequestsPerSocket: 1_000,
});

export const P2P_ABUSE_LIMIT_BOUNDS = Object.freeze({
  maxMessageBytes: 8_000_000,
  maxPerConnectionRatePerSec: 2_000,
  maxPerConnectionBurst: 4_000,
  maxPerPeerRatePerSec: 2_000,
  maxPerPeerBurst: 4_000,
  maxPerPubkeyRatePerSec: 2_000,
  maxPerPubkeyBurst: 4_000,
  maxRateBuckets: 100_000,
  maxConnectionsPerPeer: 1_024,
  maxConnectionsGlobal: 100_000,
  maxOutstandingRequestsPerPeer: 256,
  maxOutstandingRequestsTotal: 2_048,
  maxConcurrentRequests: 1_024,
  maxQueueLength: 4_096,
  maxHeaderBytes: 64 * 1024,
  headersTimeoutMs: 60_000,
  requestTimeoutMs: 120_000,
  keepAliveTimeoutMs: 60_000,
  maxRequestsPerSocket: 100_000,
});

export class P2PAbuseError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.name = "P2PAbuseError";
    this.code = code;
  }
}

function invalid(message) {
  throw new P2PAbuseError("P2P_ABUSE_CONFIG_INVALID", message);
}

export function normalizeP2PAbuseLimits(input = {}) {
  if (input === null || input === undefined) input = {};
  if (typeof input !== "object" || Array.isArray(input)) invalid("P2P abuse limits must be a JSON object.");
  const proto = Object.getPrototypeOf(input);
  if (proto !== Object.prototype && proto !== null) invalid("P2P abuse limits must be a plain object.");
  const result = { ...P2P_ABUSE_LIMIT_DEFAULTS };
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key !== "string" || !Object.hasOwn(P2P_ABUSE_LIMIT_DEFAULTS, key)) {
      invalid(`Unknown P2P abuse limit: ${String(key)}`);
    }
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (!descriptor || !Object.hasOwn(descriptor, "value") || !descriptor.enumerable) {
      invalid(`P2P abuse limit ${key} must be a plain data property.`);
    }
    const value = descriptor.value;
    const maximum = P2P_ABUSE_LIMIT_BOUNDS[key];
    if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
      invalid(`P2P abuse limit ${key} must be an integer between 1 and ${maximum}.`);
    }
    result[key] = value;
  }
  return Object.freeze(result);
}

// Fixed token bucket helper. It accepts an existing bucket and returns the
// updated bucket plus whether one token was consumed. This is shared by the
// per-connection limiter (WeakMap keyed by socket) and keyed limiters.
export function consumeToken(bucket, ratePerSec, burst, now) {
  let current = bucket;
  if (!current) current = { tokens: burst, at: now };
  else {
    current.tokens = Math.min(burst, current.tokens + ((now - current.at) * ratePerSec) / 1000);
    current.at = now;
  }
  if (current.tokens < 1) return { allowed: false, bucket: current };
  current.tokens -= 1;
  return { allowed: true, bucket: current };
}

function validRate(ratePerSec, burst) {
  if (!Number.isSafeInteger(ratePerSec) || ratePerSec < 1) throw new TypeError("ratePerSec must be a positive safe integer");
  if (!Number.isSafeInteger(burst) || burst < 1) throw new TypeError("burst must be a positive safe integer");
}

// Per-connection limiter keyed by the socket object. A WeakMap means closed
// connections cannot grow retained memory, and no timer or cleanup scan exists.
export function createConnectionRateLimiter({ ratePerSec = P2P_ABUSE_LIMIT_DEFAULTS.maxPerConnectionRatePerSec, burst = P2P_ABUSE_LIMIT_DEFAULTS.maxPerConnectionBurst } = {}) {
  validRate(ratePerSec, burst);
  const buckets = new WeakMap();
  let lastNow = 0;
  return (socket) => {
    if (socket === null || (typeof socket !== "object" && typeof socket !== "function")) return false;
    const now = Math.max(Date.now(), lastNow);
    lastNow = now;
    const result = consumeToken(buckets.get(socket), ratePerSec, burst, now);
    buckets.set(socket, result.bucket);
    return result.allowed;
  };
}

export class P2PConnectionLimiter {
  constructor({ maxPerPeer, maxGlobal } = {}) {
    if (!Number.isSafeInteger(maxPerPeer) || maxPerPeer < 1) throw new TypeError("maxPerPeer must be a positive safe integer");
    if (!Number.isSafeInteger(maxGlobal) || maxGlobal < 1) throw new TypeError("maxGlobal must be a positive safe integer");
    this.maxPerPeer = maxPerPeer;
    this.maxGlobal = maxGlobal;
    this.byPeer = new Map();
    this.total = 0;
  }

  admit(peer) {
    const key = typeof peer === "string" && peer.length > 0 ? peer : "unknown";
    const count = this.byPeer.get(key) ?? 0;
    if (count >= this.maxPerPeer) return { ok: false, code: "P2P_PEER_CONNECTION_LIMIT" };
    if (this.total >= this.maxGlobal) return { ok: false, code: "P2P_GLOBAL_CONNECTION_LIMIT" };
    this.byPeer.set(key, count + 1);
    this.total += 1;
    return { ok: true };
  }

  release(peer) {
    const key = typeof peer === "string" && peer.length > 0 ? peer : "unknown";
    const count = this.byPeer.get(key) ?? 0;
    if (count <= 1) this.byPeer.delete(key);
    else this.byPeer.set(key, count - 1);
    if (this.total > 0) this.total -= 1;
  }

  stats() {
    return { total: this.total, peers: this.byPeer.size, maxPerPeer: this.maxPerPeer, maxGlobal: this.maxGlobal };
  }
}

export class P2POutstandingLimiter {
  constructor({ maxPerPeer, maxTotal } = {}) {
    if (!Number.isSafeInteger(maxPerPeer) || maxPerPeer < 1) throw new TypeError("maxPerPeer must be a positive safe integer");
    if (!Number.isSafeInteger(maxTotal) || maxTotal < 1) throw new TypeError("maxTotal must be a positive safe integer");
    this.maxPerPeer = maxPerPeer;
    this.maxTotal = maxTotal;
    this.byPeer = new Map();
    this.total = 0;
  }

  admit(peer) {
    const key = typeof peer === "string" && peer.length > 0 ? peer : "unknown";
    const count = this.byPeer.get(key) ?? 0;
    if (count >= this.maxPerPeer) return { ok: false, code: "P2P_PEER_OUTSTANDING_LIMIT" };
    if (this.total >= this.maxTotal) return { ok: false, code: "P2P_GLOBAL_OUTSTANDING_LIMIT" };
    this.byPeer.set(key, count + 1);
    this.total += 1;
    return { ok: true };
  }

  release(peer) {
    const key = typeof peer === "string" && peer.length > 0 ? peer : "unknown";
    const count = this.byPeer.get(key) ?? 0;
    if (count <= 1) this.byPeer.delete(key);
    else this.byPeer.set(key, count - 1);
    if (this.total > 0) this.total -= 1;
  }

  stats() {
    return { total: this.total, peers: this.byPeer.size, maxPerPeer: this.maxPerPeer, maxTotal: this.maxTotal };
  }
}

// Bounded work queue with a maximum number of active tasks and a maximum
// number of waiting tasks. When the queue is full, submit throws P2P_QUEUE_FULL
// and retains nothing. The queue never grows beyond maxLength.
export class BoundedQueue {
  constructor({ maxLength = 64, maxConcurrent = 1 } = {}) {
    if (!Number.isSafeInteger(maxLength) || maxLength < 1) throw new TypeError("maxLength must be a positive safe integer");
    if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) throw new TypeError("maxConcurrent must be a positive safe integer");
    this.maxLength = maxLength;
    this.maxConcurrent = maxConcurrent;
    this.queue = [];
    this.active = 0;
    this.rejected = 0;
  }

  get length() {
    return this.queue.length;
  }

  // B123: explicit backpressure. Returns { accepted: false, code } immediately
  // when full; never blocks and never retains the rejected task.
  enqueue(task) {
    if (typeof task !== "function") throw new TypeError("queue task must be a function");
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return { accepted: true, promise: this.#run(task) };
    }
    if (this.queue.length >= this.maxLength) {
      this.rejected += 1;
      return { accepted: false, code: "P2P_QUEUE_FULL", stats: this.stats() };
    }
    const promise = new Promise((resolve, reject) => {
      this.queue.push({ task, resolve, reject });
    });
    return { accepted: true, promise };
  }

  submit(task) {
    const result = this.enqueue(task);
    if (!result.accepted) {
      throw new P2PAbuseError(result.code, "The P2P request queue is full.");
    }
    return result.promise;
  }

  #run(task) {
    return Promise.resolve()
      .then(task)
      .finally(() => {
        this.active -= 1;
        this.#drain();
      });
  }

  #drain() {
    while (this.active < this.maxConcurrent && this.queue.length > 0) {
      const next = this.queue.shift();
      this.active += 1;
      Promise.resolve()
        .then(next.task)
        .then(next.resolve, next.reject)
        .finally(() => {
          this.active -= 1;
          this.#drain();
        });
    }
  }

  stats() {
    return {
      active: this.active, queued: this.queue.length, maxLength: this.maxLength,
      maxConcurrent: this.maxConcurrent, rejected: this.rejected, backpressure: this.rejected,
    };
  }
}

// B146: bounded inbound message queue per peer with a total buffered-byte cap.
// Fails closed with P2P_QUEUE_OVERFLOW instead of growing memory under a flood.
export class P2PInboundQueue {
  constructor({ maxPendingPerPeer = 64, maxPendingGlobal = 1024, maxBufferedBytesPerPeer = 1024 * 1024 } = {}) {
    if (!Number.isSafeInteger(maxPendingPerPeer) || maxPendingPerPeer < 1) throw new TypeError("maxPendingPerPeer must be a positive safe integer");
    if (!Number.isSafeInteger(maxPendingGlobal) || maxPendingGlobal < 1) throw new TypeError("maxPendingGlobal must be a positive safe integer");
    if (!Number.isSafeInteger(maxBufferedBytesPerPeer) || maxBufferedBytesPerPeer < 1) throw new TypeError("maxBufferedBytesPerPeer must be a positive safe integer");
    this.maxPendingPerPeer = maxPendingPerPeer;
    this.maxPendingGlobal = maxPendingGlobal;
    this.maxBufferedBytesPerPeer = maxBufferedBytesPerPeer;
    this.byPeer = new Map();
    this.total = 0;
    this.rejected = 0;
  }
  enqueue(peerId, size = 0) {
    const key = typeof peerId === "string" && peerId.length > 0 ? peerId : "unknown";
    const n = Number.isSafeInteger(size) && size >= 0 ? size : 0;
    const st = this.byPeer.get(key) ?? { count: 0, bytes: 0 };
    if (st.count >= this.maxPendingPerPeer) { this.rejected += 1; return { ok: false, code: "P2P_QUEUE_OVERFLOW", stats: this.stats() }; }
    if (this.total >= this.maxPendingGlobal) { this.rejected += 1; return { ok: false, code: "P2P_QUEUE_OVERFLOW", stats: this.stats() }; }
    if (st.bytes + n > this.maxBufferedBytesPerPeer) { this.rejected += 1; return { ok: false, code: "P2P_QUEUE_OVERFLOW", stats: this.stats() }; }
    st.count += 1;
    st.bytes += n;
    this.byPeer.set(key, st);
    this.total += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const cur = this.byPeer.get(key);
      if (cur) {
        if (cur.count <= 1) this.byPeer.delete(key);
        else { cur.count -= 1; cur.bytes = Math.max(0, cur.bytes - n); this.byPeer.set(key, cur); }
      }
      if (this.total > 0) this.total -= 1;
    };
    return { ok: true, release, stats: this.stats() };
  }
  stats() {
    return { total: this.total, peers: this.byPeer.size, maxPendingPerPeer: this.maxPendingPerPeer, maxPendingGlobal: this.maxPendingGlobal, maxBufferedBytesPerPeer: this.maxBufferedBytesPerPeer, rejected: this.rejected };
  }
}

// B146: bounded concurrent in-flight (handshakes / requests) per peer + global.
export class P2PInflightLimiter {
  constructor({ maxPerPeer = 8, maxGlobal = 64 } = {}) {
    if (!Number.isSafeInteger(maxPerPeer) || maxPerPeer < 1) throw new TypeError("maxPerPeer must be a positive safe integer");
    if (!Number.isSafeInteger(maxGlobal) || maxGlobal < 1) throw new TypeError("maxGlobal must be a positive safe integer");
    this.maxPerPeer = maxPerPeer;
    this.maxGlobal = maxGlobal;
    this.byPeer = new Map();
    this.total = 0;
    this.rejected = 0;
  }
  acquire(peerId) {
    const key = typeof peerId === "string" && peerId.length > 0 ? peerId : "unknown";
    const count = this.byPeer.get(key) ?? 0;
    if (count >= this.maxPerPeer) { this.rejected += 1; return { ok: false, code: "P2P_PEER_INFLIGHT_LIMIT", stats: this.stats() }; }
    if (this.total >= this.maxGlobal) { this.rejected += 1; return { ok: false, code: "P2P_PEER_INFLIGHT_LIMIT", stats: this.stats() }; }
    this.byPeer.set(key, count + 1);
    this.total += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const cur = this.byPeer.get(key) ?? 0;
      if (cur <= 1) this.byPeer.delete(key);
      else this.byPeer.set(key, cur - 1);
      if (this.total > 0) this.total -= 1;
    };
    return { ok: true, release, stats: this.stats() };
  }
  release(peerId) {
    const key = typeof peerId === "string" && peerId.length > 0 ? peerId : "unknown";
    const cur = this.byPeer.get(key) ?? 0;
    if (cur <= 1) this.byPeer.delete(key);
    else this.byPeer.set(key, cur - 1);
    if (this.total > 0) this.total -= 1;
  }
  stats() { return { total: this.total, peers: this.byPeer.size, maxPerPeer: this.maxPerPeer, maxGlobal: this.maxGlobal, rejected: this.rejected }; }
}

export const P2PHandshakeLimiter = P2PInflightLimiter;
export const P2PInflightGuard = P2PInflightLimiter;
