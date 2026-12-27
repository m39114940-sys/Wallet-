// Durable-ish in-memory claim store for mining rewards.
// Prevents double claims by (identity, height, blockHash).

export class RewardClaimError extends Error {
  constructor(code, message) { super(message ?? code); this.name = "RewardClaimError"; this.code = code; }
}
const fail = (code, message) => { throw new RewardClaimError(code, message); };

export class RewardClaimStore {
  constructor({ maxPerMinute = 60, now = Date.now, blockedPeers = new Set() } = {}) {
    if (!Number.isSafeInteger(maxPerMinute) || maxPerMinute < 1) fail("REWARD_CLAIM_CONFIG_INVALID", "maxPerMinute must be positive");
    this.maxPerMinute = maxPerMinute;
    this.now = typeof now === "function" ? now : () => Date.now();
    this.claims = new Map(); // key -> record
    this.claimTimes = new Map(); // identity -> number[]
    this.blockedPeers = blockedPeers instanceof Set ? blockedPeers : new Set(blockedPeers || []);
    this.duplicateClaims = 0;
    this.rejectedShares = 0;
  }

  key(identity, height, blockHash) {
    if (typeof identity !== "string" || identity.length === 0) fail("REWARD_CLAIM_IDENTITY_INVALID", "identity required");
    if (!Number.isSafeInteger(height) || height < 0) fail("REWARD_CLAIM_HEIGHT_INVALID", "height invalid");
    if (typeof blockHash !== "string" || blockHash.length === 0) fail("REWARD_CLAIM_HASH_INVALID", "blockHash required");
    return `${identity}:${height}:${blockHash}`;
  }

  isBlocked(peerId) {
    return this.blockedPeers.has(peerId);
  }

  blockPeer(peerId) {
    if (typeof peerId !== "string" || peerId.length === 0) fail("REWARD_CLAIM_PEER_INVALID", "peer required");
    this.blockedPeers.add(peerId);
    return true;
  }

  checkRate(identity) {
    const now = this.now();
    const arr = this.claimTimes.get(identity) || [];
    const recent = arr.filter((t) => now - t < 60000);
    if (recent.length >= this.maxPerMinute) {
      this.rejectedShares += 1;
      fail("REWARD_CLAIM_RATE_LIMITED", "too many claims per minute");
    }
    recent.push(now);
    this.claimTimes.set(identity, recent);
    return true;
  }

  recordClaim({ identity, height, blockHash, peerId = null, hybridSignature = null, hybridPublicKey = null, verifyHybrid = null }) {
    if (peerId && this.isBlocked(peerId)) {
      this.rejectedShares += 1;
      fail("REWARD_CLAIM_PEER_BLOCKED", "peer is blocked");
    }
    const k = this.key(identity, height, blockHash);
    if (this.claims.has(k)) {
      this.duplicateClaims += 1;
      fail("REWARD_SECURITY_DUPLICATE_CREDIT", "duplicate claim");
    }
    if (typeof verifyHybrid === "function" && hybridSignature && hybridPublicKey) {
      const ok = verifyHybrid(hybridPublicKey, `${identity}:${height}:${blockHash}`, hybridSignature);
      if (!ok) {
        this.rejectedShares += 1;
        fail("REWARD_CLAIM_SIGNATURE_INVALID", "hybrid signature invalid");
      }
    }
    this.checkRate(identity);
    const record = Object.freeze({ identity, height, blockHash, peerId, claimedAt: this.now() });
    this.claims.set(k, record);
    return record;
  }

  stats() {
    return {
      claims: this.claims.size,
      duplicateClaims: this.duplicateClaims,
      rejectedShares: this.rejectedShares,
      blockedPeers: this.blockedPeers.size,
    };
  }
}

export { RewardClaimStore as ClaimStore };
