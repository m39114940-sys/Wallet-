// Durable append-only claim store for mining rewards.
// JSONL + fsync, crash-safe load (ignores a truncated final line).

import fs from "node:fs";
import crypto from "node:crypto";

export class RewardClaimError extends Error {
  constructor(code, message) { super(message ?? code); this.name = "RewardClaimError"; this.code = code; }
}
const fail = (code, message) => { throw new RewardClaimError(code, message); };

export function identityFromPublicKey(publicKey) {
  const value = (typeof publicKey === "string") ? publicKey : (publicKey ? String(publicKey) : "");
  if (value.length === 0) fail("REWARD_CLAIM_PUBKEY_INVALID", "public key required");
  return crypto.createHash("sha256").update(value).digest("hex");
}

export class RewardClaimStore {
  constructor({ filePath = null, maxPerMinute = 60, now = Date.now, hybrid = true, blockedPeers = new Set() } = {}) {
    if (!Number.isSafeInteger(maxPerMinute) || maxPerMinute < 1) fail("REWARD_CLAIM_CONFIG_INVALID", "maxPerMinute must be positive");
    this.filePath = filePath;
    this.maxPerMinute = maxPerMinute;
    this.now = typeof now === "function" ? now : () => Date.now();
    this.hybrid = hybrid !== false;
    this.claims = new Map();
    this.claimTimes = new Map();
    this.blockedPeers = blockedPeers instanceof Set ? blockedPeers : new Set(blockedPeers || []);
    this.usedSignatures = new Set();
    this.duplicateClaims = 0;
    this.rejectedShares = 0;
    if (this.filePath) this.load();
  }

  key(identity, height, blockHash) {
    if (typeof identity !== "string" || identity.length === 0) fail("REWARD_CLAIM_IDENTITY_INVALID", "identity required");
    if (!Number.isSafeInteger(height) || height < 0) fail("REWARD_CLAIM_HEIGHT_INVALID", "height invalid");
    if (typeof blockHash !== "string" || blockHash.length === 0) fail("REWARD_CLAIM_HASH_INVALID", "blockHash required");
    return `${identity}:${height}:${blockHash}`;
  }

  isBlocked(peerId) { return this.blockedPeers.has(peerId); }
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

  appendLine(obj) {
    if (!this.filePath) return;
    const line = JSON.stringify(obj) + "\n";
    const fd = fs.openSync(this.filePath, "a", 0o600);
    try {
      fs.writeSync(fd, line);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }

  load() {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    const raw = fs.readFileSync(this.filePath, "utf8");
    const lines = raw.split("\n");
    // Drop a possible trailing empty element from final newline.
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line === "") continue;
      let obj;
      try { obj = JSON.parse(line); }
      catch {
        // Truncated final line: stop, do not crash.
        break;
      }
      if (!obj || typeof obj !== "object") continue;
      if (obj.type === "claim") {
        const k = this.key(obj.identity, obj.height, obj.blockHash);
        this.claims.set(k, Object.freeze({ identity: obj.identity, height: obj.height, blockHash: obj.blockHash, peerId: obj.peerId ?? null, claimedAt: obj.claimedAt ?? this.now() }));
      } else if (obj.type === "sig") {
        this.usedSignatures.add(obj.value);
      }
    }
  }

  recordClaim({ identity, height, blockHash, peerId = null, publicKey = null, signature = null, chainId = null, verifyHybrid = null }) {
    if (peerId && this.isBlocked(peerId)) {
      this.rejectedShares += 1;
      fail("REWARD_CLAIM_PEER_BLOCKED", "peer is blocked");
    }
    // Hybrid mode: signature required.
    if (this.hybrid) {
      if (typeof signature !== "string" || signature.length === 0) {
        this.rejectedShares += 1;
        fail("REWARD_CLAIM_SIGNATURE_REQUIRED", "signature required");
      }
      if (publicKey === null || publicKey === undefined) {
        this.rejectedShares += 1;
        fail("REWARD_CLAIM_SIGNATURE_REQUIRED", "public key required");
      }
    }
    // Identity derived from public key.
    if (publicKey !== null && publicKey !== undefined) {
      const derived = identityFromPublicKey(publicKey);
      if (derived !== identity) {
        this.rejectedShares += 1;
        fail("REWARD_CLAIM_IDENTITY_MISMATCH", "identity does not match public key");
      }
    }
    const k = this.key(identity, height, blockHash);
    if (this.claims.has(k)) {
      this.duplicateClaims += 1;
      fail("REWARD_SECURITY_DUPLICATE_CREDIT", "duplicate claim");
    }
    // Signature verification covering chainId:height:blockHash:reward-claim
    const message = `${chainId ?? ""}:${height}:${blockHash}:reward-claim`;
    if (this.hybrid && typeof verifyHybrid === "function") {
      const ok = verifyHybrid(publicKey, message, signature);
      if (!ok) {
        this.rejectedShares += 1;
        fail("REWARD_CLAIM_SIGNATURE_INVALID", "hybrid signature invalid");
      }
    }
    // Replay check
    if (this.hybrid && signature) {
      const sigHash = crypto.createHash("sha256").update(String(signature)).digest("hex");
      if (this.usedSignatures.has(sigHash)) {
        this.rejectedShares += 1;
        fail("REWARD_CLAIM_REPLAY", "reused signature");
      }
      this.usedSignatures.add(sigHash);
      this.appendLine({ type: "sig", value: sigHash });
    }
    this.checkRate(identity);
    const record = Object.freeze({ identity, height, blockHash, peerId, claimedAt: this.now() });
    this.claims.set(k, record);
    this.appendLine({ type: "claim", identity, height, blockHash, peerId, claimedAt: record.claimedAt });
    return record;
  }

  stats() {
    return {
      claims: this.claims.size,
      duplicateClaims: this.duplicateClaims,
      rejectedShares: this.rejectedShares,
      blockedPeers: this.blockedPeers.size,
      usedSignatures: this.usedSignatures.size,
    };
  }
}

export { RewardClaimStore as ClaimStore };
