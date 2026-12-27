// Open mining session: requests work, computes, signs, submits shares.
// Pause/resume preserves nonce progress without loss.
import { allocateNonceRange } from "./job.js";
import { signShare } from "./identity.js";
import { mine, workHash } from "../chain/pow.js";

export class MiningSession {
  constructor({
    identity = null,
    peerPool = null,
    workSource = null,
    submitShare = null,
    resourceGuard = null,
    maxDifficulty = null,
    threads = 1,
    onShare = null,
    onStatus = null,
  } = {}) {
    this.identity = identity;
    this.peerPool = peerPool;
    this.workSource = workSource;
    this.submitShare = typeof submitShare === "function" ? submitShare : null;
    this.resourceGuard = resourceGuard;
    this.maxDifficulty = maxDifficulty;
    this.threads = Math.max(1, threads | 0 || 1);
    this.onShare = typeof onShare === "function" ? onShare : null;
    this.onStatus = typeof onStatus === "function" ? onStatus : null;
    this.state = "idle"; // idle|running|paused|stopped
    this.job = null;
    this.range = null;
    this.consumed = 0;
    this.lastShare = null;
    this.stats = { shares: 0, attempts: 0, startedAt: null };
    this._checkpoint = null;
  }

  async requestWork() {
    if (this.peerPool && typeof this.peerPool.fetchWork === "function") {
      this.job = await this.peerPool.fetchWork();
    } else if (typeof this.workSource === "function") {
      this.job = await this.workSource();
    } else {
      throw new Error("no work source");
    }
    this.range = allocateNonceRange(this.job, { cursor: 0, count: 65536 });
    this.consumed = 0;
    this._emit("work", this.job);
    return this.job;
  }

  async compute() {
    if (!this.job) await this.requestWork();
    if (this.state === "paused") throw new Error("session paused");
    // resource guard
    if (this.resourceGuard && typeof this.resourceGuard.check === "function") {
      const ok = this.resourceGuard.check();
      if (ok === false) throw new Error("resources unavailable");
    }
    const target = BigInt("0x" + this.job.target);
    const header = {
      chainId: this.job.chainId,
      height: this.job.height,
      parentHash: this.job.parentHash,
      merkleRoot: this.job.merkleRoot,
      timestamp: this.job.timestamp,
      target,
      nonce: this.range.start,
    };
    const startNonce = this.range.start + this.consumed;
    const maxAttempts = this.range.count - this.consumed;
    if (maxAttempts <= 0) {
      // request new range
      const newRange = allocateNonceRange(this.job, { cursor: this.range.start + this.range.count, count: 65536 });
      this.range = newRange;
      this.consumed = 0;
    }
    let found = null;
    try {
      const candidate = mine({ ...header, nonce: startNonce }, Math.max(1, maxAttempts));
      // mine() starts nonce at 0 internally; recompute manually instead
      found = null;
    } catch {}
    // Manual bounded search honoring startNonce
    const end = startNonce + Math.max(1, maxAttempts);
    for (let n = startNonce; n < end; n++) {
      const cand = { ...header, nonce: n };
      const h = workHash(cand);
      if (h <= target) { found = { ...cand, hash: h.toString(16).padStart(64, "0") }; break; }
      this.stats.attempts++;
    }
    if (!found) {
      this.consumed = this.range.count;
      return null;
    }
    const consumedNow = found.nonce - this.range.start + 1;
    this.consumed = consumedNow;
    const share = { jobId: this.job.jobId, nonce: found.nonce, hash: found.hash, chainId: this.job.chainId, height: this.job.height, parentHash: this.job.parentHash };
    const signed = this.identity ? await signShare(this.identity, share) : share;
    this.lastShare = signed;
    if (this.onShare) this.onShare(signed);
    return signed;
  }

  async submit(share) {
    const s = share ?? this.lastShare;
    if (!s) throw new Error("no share to submit");
    if (this.submitShare) {
      const res = await this.submitShare(s);
      return res;
    }
    return { ok: true, share: s };
  }

  async runOnce() {
    this.state = "running";
    this.stats.startedAt = this.stats.startedAt ?? Date.now();
    const share = await this.compute();
    if (share) { const res = await this.submit(share); if (res && res.ok === true) this.stats.shares++; }
    return share;
  }

  pause() {
    this.state = "paused";
    this._checkpoint = {
      jobId: this.job?.jobId ?? null,
      nonceRange: this.range ? { start: this.range.start, count: this.range.count, consumed: this.consumed } : null,
      lastShare: this.lastShare,
      savedAt: Date.now(),
    };
    return this._checkpoint;
  }

  resume(checkpoint = null) {
    const cp = checkpoint ?? this._checkpoint;
    if (cp) {
      this._checkpoint = cp;
      if (cp.nonceRange) {
        this.range = { start: cp.nonceRange.start, count: cp.nonceRange.count };
        this.consumed = cp.nonceRange.consumed ?? 0;
      }
      this.lastShare = cp.lastShare ?? this.lastShare;
    }
    this.state = "running";
    return this;
  }

  stop() {
    this.state = "stopped";
    return this.stats;
  }

  checkpoint() {
    return this._checkpoint ?? this.pause();
  }

  _emit(type, data) {
    if (this.onStatus) this.onStatus(type, data);
  }
}

export default MiningSession;
