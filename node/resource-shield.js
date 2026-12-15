// Multi-axis admission control for the validator HTTP surface.
// Per-source limits stop one address; per-certificate limits stop an authenticated
// peer rotating source addresses; a global in-flight cap bounds aggregate handler work.
// All tracking tables are bounded and fail closed when no expired slot can be reclaimed.

const DEFAULTS = Object.freeze({
  sourceRatePerSec: 200,
  sourceBurst: 400,
  identityRatePerSec: 200,
  identityBurst: 400,
  maxBuckets: 10_000,
  bucketIdleMs: 60_000,
  maxConcurrent: 512,
  reservedCritical: 32,
});

export class PeerAdmissionShield {
  constructor(options = {}) {
    this.options = { ...DEFAULTS, ...options };
    for (const key of ["sourceRatePerSec", "sourceBurst", "identityRatePerSec", "identityBurst", "maxBuckets", "bucketIdleMs", "maxConcurrent"]) {
      if (!Number.isSafeInteger(this.options[key]) || this.options[key] < 1) {
        throw new TypeError(`${key} must be a positive safe integer`);
      }
    }
    if (this.options.reservedCritical >= this.options.maxConcurrent) {
      throw new TypeError("reservedCritical must be less than maxConcurrent");
    }
    this.sourceBuckets = new Map();
    this.identityBuckets = new Map();
    this.active = 0;
    this.lastNow = 0;
    this.now = typeof options.now === "function" ? options.now : () => Date.now();
  }

  _time() {
    const current = this.now();
    this.lastNow = Math.max(this.lastNow, current);
    return this.lastNow;
  }

  _bucket(map, key, rate, burst, now) {
    let bucket = map.get(key);
    if (!bucket) {
      while (map.size >= this.options.maxBuckets) {
        const oldest = map.entries().next().value;
        if (!oldest || now - oldest[1].at <= this.options.bucketIdleMs) return null;
        map.delete(oldest[0]);
      }
      bucket = { tokens: burst, at: now };
    } else {
      bucket.tokens = Math.min(burst, bucket.tokens + ((now - bucket.at) * rate) / 1000);
      bucket.at = now;
      map.delete(key);
    }
    return bucket;
  }

  acquire({ source, identity = null, lane = "regular" } = {}) {
    if (typeof source !== "string" || source.length === 0 || source.length > 256) {
      return { allowed: false, reason: "invalid-source" };
    }
    if (identity !== null && (typeof identity !== "string" || identity.length === 0 || identity.length > 256)) {
      return { allowed: false, reason: "invalid-identity" };
    }
    if (this.active >= this.options.maxConcurrent) return { allowed: false, reason: "global-concurrency" };

    const now = this._time();
    const sourceBucket = this._bucket(this.sourceBuckets, source, this.options.sourceRatePerSec, this.options.sourceBurst, now);
    if (!sourceBucket) return { allowed: false, reason: "source-table-full" };
    const identityBucket = identity === null ? null : this._bucket(
      this.identityBuckets, identity, this.options.identityRatePerSec, this.options.identityBurst, now,
    );
    if (identity !== null && !identityBucket) {
      this.sourceBuckets.set(source, sourceBucket);
      return { allowed: false, reason: "identity-table-full" };
    }

    if (sourceBucket.tokens < 1) {
      this.sourceBuckets.set(source, sourceBucket);
      if (identityBucket) this.identityBuckets.set(identity, identityBucket);
      return { allowed: false, reason: "source-rate" };
    }
    if (identityBucket && identityBucket.tokens < 1) {
      this.sourceBuckets.set(source, sourceBucket);
      this.identityBuckets.set(identity, identityBucket);
      return { allowed: false, reason: "identity-rate" };
    }

    sourceBucket.tokens -= 1;
    this.sourceBuckets.set(source, sourceBucket);
    if (identityBucket) {
      identityBucket.tokens -= 1;
      this.identityBuckets.set(identity, identityBucket);
    }
    this.active += 1;
    let released = false;
    return {
      allowed: true,
      release: () => {
        if (released) return;
        released = true;
        this.active = Math.max(0, this.active - 1);
      },
    };
  }
}
