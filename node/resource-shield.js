// Multi-axis admission control for the validator HTTP surface.
// Regular traffic cannot consume the reserved consensus lane or its independent quotas.
const DEFAULTS = Object.freeze({
  sourceRatePerSec: 200, sourceBurst: 400,
  identityRatePerSec: 200, identityBurst: 400,
  maxBuckets: 10_000, bucketIdleMs: 60_000,
  maxConcurrent: 512, reservedCritical: 32,
});

export class PeerAdmissionShield {
  constructor(options = {}) {
    this.options = { ...DEFAULTS, ...options };
    if (options.reservedCritical === undefined) {
      this.options.reservedCritical = Math.min(DEFAULTS.reservedCritical, Math.floor(this.options.maxConcurrent / 16));
    }
    for (const key of ["sourceRatePerSec", "sourceBurst", "identityRatePerSec", "identityBurst", "maxBuckets", "bucketIdleMs", "maxConcurrent"]) {
      if (!Number.isSafeInteger(this.options[key]) || this.options[key] < 1) throw new TypeError(`${key} must be a positive safe integer`);
    }
    if (!Number.isSafeInteger(this.options.reservedCritical) || this.options.reservedCritical < 0 ||
        this.options.reservedCritical >= this.options.maxConcurrent) {
      throw new TypeError("reservedCritical must be a non-negative safe integer less than maxConcurrent");
    }
    this.sourceBuckets = { regular: new Map(), critical: new Map() };
    this.identityBuckets = { regular: new Map(), critical: new Map() };
    this.active = 0;
    this.lastNow = 0;
    this.now = typeof options.now === "function" ? options.now : () => Date.now();
  }

  _time() {
    this.lastNow = Math.max(this.lastNow, this.now());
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
    if (typeof source !== "string" || source.length === 0 || source.length > 256) return { allowed: false, reason: "invalid-source" };
    if (identity !== null && (typeof identity !== "string" || identity.length === 0 || identity.length > 256)) return { allowed: false, reason: "invalid-identity" };
    if (lane !== "regular" && lane !== "critical") return { allowed: false, reason: "invalid-lane" };
    const limit = lane === "critical" ? this.options.maxConcurrent : this.options.maxConcurrent - this.options.reservedCritical;
    if (this.active >= limit) return { allowed: false, reason: "global-concurrency" };

    const now = this._time();
    const sourceMap = this.sourceBuckets[lane];
    const identityMap = this.identityBuckets[lane];
    const sourceBucket = this._bucket(sourceMap, source, this.options.sourceRatePerSec, this.options.sourceBurst, now);
    if (!sourceBucket) return { allowed: false, reason: "source-table-full" };
    const identityBucket = identity === null ? null : this._bucket(identityMap, identity, this.options.identityRatePerSec, this.options.identityBurst, now);
    if (identity !== null && !identityBucket) {
      sourceMap.set(source, sourceBucket);
      return { allowed: false, reason: "identity-table-full" };
    }

    if (sourceBucket.tokens < 1) {
      sourceMap.set(source, sourceBucket);
      if (identityBucket) identityMap.set(identity, identityBucket);
      return { allowed: false, reason: "source-rate" };
    }
    if (identityBucket && identityBucket.tokens < 1) {
      sourceMap.set(source, sourceBucket);
      identityMap.set(identity, identityBucket);
      return { allowed: false, reason: "identity-rate" };
    }

    sourceBucket.tokens -= 1;
    sourceMap.set(source, sourceBucket);
    if (identityBucket) {
      identityBucket.tokens -= 1;
      identityMap.set(identity, identityBucket);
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
