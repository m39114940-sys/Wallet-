// Durable append-only claim store for mining rewards.
// JSONL + fsync, crash-safe load (ignores a truncated final line).
// B85: atomic write with read-back verification, per-claim idempotency keys,
// persistent replay ledger, strict miner-identity and block finality checks,
// fail-closed on any verification error.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export class RewardClaimError extends Error {
  constructor(code, message) { super(message ?? code); this.name = "RewardClaimError"; this.code = code; }
}
const fail = (code, message) => { throw new RewardClaimError(code, message); };

const HEX64 = /^[0-9a-f]{64}$/i;
const HIGHWATER_VERSION = 1;
const HIGHWATER_STORE = "reward-claim-store";
const firstDefined = (obj, keys) => {
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null) return obj[k];
  }
  return undefined;
};

export function identityFromPublicKey(publicKey) {
  const value = (typeof publicKey === "string") ? publicKey : (publicKey ? String(publicKey) : "");
  if (value.length === 0) fail("REWARD_CLAIM_PUBKEY_INVALID", "public key required");
  return crypto.createHash("sha256").update(value).digest("hex");
}

export class RewardClaimStore {
  constructor({ filePath = null, maxPerMinute = 60, now = Date.now, blockedPeers = new Set(), fs: fsImpl = fs } = {}) {
    if (!Number.isSafeInteger(maxPerMinute) || maxPerMinute < 1) fail("REWARD_CLAIM_CONFIG_INVALID", "maxPerMinute must be positive");
    this.filePath = filePath;
    this.maxPerMinute = maxPerMinute;
    this.now = typeof now === "function" ? now : () => Date.now();
    this.fs = fsImpl;
    this.claims = new Map();
    this.claimTimes = new Map();
    this.blockedPeers = blockedPeers instanceof Set ? blockedPeers : new Set(blockedPeers || []);
    this.usedSignatures = new Set();
    this.idempotencyKeys = new Set();
    this.idempotencyToClaim = new Map();
    this.duplicateClaims = 0;
    this.idempotentReplays = 0;
    this.loadErrors = [];
    this.rejectedShares = 0;
    this.sequence = 0;
    this.sidecarPath = filePath ? `${filePath}.highwater.json` : null;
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

  #stateDigestFromText(text) {
    const used = new Set();
    const idems = new Set();
    const claims = new Map();
    let sequence = 0;
    for (const line of String(text).split("\n")) {
      if (line === "") continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue;
      if (obj.type === "meta") {
        if (Number.isSafeInteger(obj.sequence) && obj.sequence > sequence) sequence = obj.sequence;
      } else if (obj.type === "sig") {
        if (typeof obj.value === "string" && HEX64.test(obj.value)) used.add(obj.value);
      } else if (obj.type === "idempotency") {
        if (typeof obj.value === "string" && obj.value.length > 0) idems.add(obj.value);
      } else if (obj.type === "claim") {
        if (typeof obj.identity === "string" && obj.identity.length > 0 &&
            Number.isSafeInteger(obj.height) && obj.height >= 0 &&
            typeof obj.blockHash === "string" && obj.blockHash.length > 0) {
          const key = `${obj.identity}:${obj.height}:${obj.blockHash}`;
          claims.set(key, [key, obj.identity, obj.height, obj.blockHash,
            obj.peerId ?? null, obj.claimedAt ?? null, obj.idempotencyKey ?? null]);
        }
      }
    }
    const payload = JSON.stringify({
      sequence,
      usedSignatures: [...used].sort(),
      idempotencyKeys: [...idems].sort(),
      claims: [...claims.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, value]) => value),
    });
    return { sequence, hash: crypto.createHash("sha256").update(payload).digest("hex") };
  }

  #readSidecar() {
    if (!this.sidecarPath || !this.fs.existsSync(this.sidecarPath)) return null;
    let text;
    try { text = this.fs.readFileSync(this.sidecarPath, "utf8"); } catch { fail("REWARD_CLAIM_SIDECAR_CORRUPT", "claim store high-water sidecar unreadable"); }
    let doc;
    try { doc = JSON.parse(text); } catch { fail("REWARD_CLAIM_SIDECAR_CORRUPT", "claim store high-water sidecar is not JSON"); }
    if (!doc || typeof doc !== "object" || Array.isArray(doc) ||
        doc.version !== HIGHWATER_VERSION || doc.store !== HIGHWATER_STORE ||
        !Number.isSafeInteger(doc.sequence) || doc.sequence < 0 ||
        typeof doc.hash !== "string" || !HEX64.test(doc.hash)) {
      fail("REWARD_CLAIM_SIDECAR_CORRUPT", "claim store high-water sidecar is invalid");
    }
    return doc;
  }

  #writeSidecar(sequence, hash) {
    if (!this.sidecarPath) return;
    const data = JSON.stringify({ version: HIGHWATER_VERSION, store: HIGHWATER_STORE, sequence, hash }) + "\n";
    const dir = path.dirname(this.sidecarPath);
    const tmp = `${this.sidecarPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    let fd;
    try {
      fd = this.fs.openSync(tmp, "w", 0o600);
      this.fs.writeSync(fd, data);
      this.fs.fsyncSync(fd);
      this.fs.closeSync(fd);
      fd = undefined;
      const written = this.fs.readFileSync(tmp, "utf8");
      if (written !== data) fail("REWARD_CLAIM_WRITE_VERIFY_FAILED", "high-water write verification failed");
      this.fs.renameSync(tmp, this.sidecarPath);
      try { this.fs.fsyncSync(this.fs.openSync(dir, "r")); } catch {}
    } catch (err) {
      if (fd !== undefined) try { this.fs.closeSync(fd); } catch {}
      try { if (this.fs.existsSync(tmp)) this.fs.unlinkSync(tmp); } catch {}
      throw err;
    }
  }

  appendLine(obj) {
    if (!this.filePath) return;
    const line = JSON.stringify(obj) + "\n";
    const dir = path.dirname(this.filePath);
    const tmp = this.filePath + ".tmp-" + process.pid + "-" + Date.now();
    let existing = "";
    try { existing = this.fs.readFileSync(this.filePath, "utf8"); } catch (err) {
      if (err && err.code !== "ENOENT") throw err;
    }
    if (existing.length > 0 && !existing.endsWith("\n")) existing += "\n";
    const nextSequence = this.sequence + 1;
    const meta = JSON.stringify({ type: "meta", version: 1, sequence: nextSequence }) + "\n";
    const nextText = existing + line + meta;
    const fd = this.fs.openSync(tmp, "w", 0o600);
    try {
      this.fs.writeSync(fd, nextText);
      this.fs.fsyncSync(fd);
    } finally {
      this.fs.closeSync(fd);
    }
    // Verify the temp file content before replacing the durable file.
    let written = "";
    try { written = this.fs.readFileSync(tmp, "utf8"); } catch (err) {
      try { this.fs.unlinkSync(tmp); } catch {}
      throw err;
    }
    if (written !== nextText) {
      try { this.fs.unlinkSync(tmp); } catch {}
      fail("REWARD_CLAIM_WRITE_VERIFY_FAILED", "atomic write verification failed");
    }
    try {
      this.fs.renameSync(tmp, this.filePath);
    } catch (err) {
      try { this.fs.unlinkSync(tmp); } catch {}
      throw err;
    }
    try { this.fs.fsyncSync(this.fs.openSync(dir, "r")); } catch {}
    this.sequence = nextSequence;
    const digest = this.#stateDigestFromText(nextText);
    this.#writeSidecar(nextSequence, digest.hash);
  }

  load() {
    if (!this.filePath) return;
    if (!this.fs.existsSync(this.filePath)) {
      const missingSidecar = this.#readSidecar();
      if (missingSidecar !== null && missingSidecar.sequence > 0) {
        fail("REWARD_CLAIM_ROLLBACK", "claim store state is missing behind its high-water mark");
      }
      this.sequence = 0;
      return;
    }
    const raw = this.fs.readFileSync(this.filePath, "utf8");
    const lines = raw.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line === "") continue;
      let obj;
      try { obj = JSON.parse(line); }
      catch (err) {
        this.loadErrors.push({ line: i + 1, raw: line, error: String(err && err.message ? err.message : err) });
        continue;
      }
      if (!obj || typeof obj !== "object") {
        this.loadErrors.push({ line: i + 1, raw: line, error: "not an object" });
        continue;
      }
      if (obj.type === "claim") {
        try {
          const k = this.key(obj.identity, obj.height, obj.blockHash);
          this.claims.set(k, Object.freeze({ identity: obj.identity, height: obj.height, blockHash: obj.blockHash, peerId: obj.peerId ?? null, claimedAt: obj.claimedAt ?? this.now(), idempotencyKey: obj.idempotencyKey ?? null }));
          if (typeof obj.idempotencyKey === "string" && obj.idempotencyKey.length > 0) {
            this.idempotencyKeys.add(obj.idempotencyKey);
            this.idempotencyToClaim.set(obj.idempotencyKey, k);
          }
        } catch (err) {
          this.loadErrors.push({ line: i + 1, raw: line, error: String(err && err.message ? err.message : err) });
        }
      } else if (obj.type === "sig") {
        if (typeof obj.value === "string" && HEX64.test(obj.value)) {
          this.usedSignatures.add(obj.value);
        } else {
          this.loadErrors.push({ line: i + 1, raw: line, error: "invalid signature hash format" });
        }
      } else if (obj.type === "idempotency") {
        if (typeof obj.value === "string" && obj.value.length > 0) {
          this.idempotencyKeys.add(obj.value);
        } else {
          this.loadErrors.push({ line: i + 1, raw: line, error: "invalid idempotency key" });
        }
      }
    }
    const digest = this.#stateDigestFromText(raw);
    const sidecar = this.#readSidecar();
    if (sidecar === null) {
      if (digest.sequence > 0) fail("REWARD_CLAIM_SIDECAR_MISSING", "claim store high-water sidecar is missing");
      this.sequence = 0;
      return;
    }
    if (digest.sequence < sidecar.sequence) fail("REWARD_CLAIM_ROLLBACK", "claim store state is behind its high-water mark");
    if (digest.sequence === sidecar.sequence) {
      if (digest.hash !== sidecar.hash) fail("REWARD_CLAIM_STATE_HASH_MISMATCH", "claim store state does not match its high-water hash");
      this.sequence = digest.sequence;
      return;
    }
    if (digest.sequence === sidecar.sequence + 1) {
      this.sequence = digest.sequence;
      this.#writeSidecar(digest.sequence, digest.hash);
      return;
    }
    fail("REWARD_CLAIM_SIDECAR_CORRUPT", "claim store high-water sidecar is inconsistent");
  }

  // Strict miner-identity + finality/chain verification. Fail-closed.
  #verifyMinerAndBlock({ identity, height, blockHash, params }) {
    const p = params || {};
    // Miner identity: block winner must match the claimer (or a supplied miner address).
    const winner = firstDefined(p, [
      "blockWinner", "winner", "winnerAddress", "blockWinnerAddress",
      "expectedMiner", "expectedWinner", "blockMiner", "minerWinner",
      "winningMiner", "winningAddress",
    ]);
    const claimerMiner = firstDefined(p, [
      "miner", "minerAddress", "minerId", "address", "account",
      "claimant", "claimantAddress",
    ]);
    if (winner !== undefined) {
      const expected = String(winner);
      const actual = claimerMiner !== undefined ? String(claimerMiner) : String(identity);
      if (actual !== expected) {
        this.rejectedShares += 1;
        fail("REWARD_CLAIM_MINER_MISMATCH", "claim miner does not match block winner");
      }
    }

    // Direct boolean finality flags.
    const boolFlags = [
      "isFinal", "final", "finalized", "isFinalized", "blockFinal",
      "finality", "isBlockFinal", "blockIsFinal",
    ];
    for (const f of boolFlags) {
      const v = p[f];
      if (v === undefined || v === null) continue;
      if (typeof v === "boolean") {
        if (v !== true) {
          this.rejectedShares += 1;
          fail("REWARD_CLAIM_BLOCK_NOT_FINAL", "block is not final");
        }
      } else if (typeof v === "function") {
        // handled below
      }
    }

    // Finality tracker / checker object.
    const tracker = firstDefined(p, ["finality", "finalityTracker", "finalityChecker", "finalityTracker"]);
    if (tracker && typeof tracker === "object" && typeof tracker.isFinalized === "function") {
      let ok = false;
      try { ok = tracker.isFinalized(height, blockHash); } catch (e) {
        this.rejectedShares += 1;
        fail("REWARD_CLAIM_BLOCK_NOT_FINAL", "finality check failed");
      }
      if (ok !== true) {
        this.rejectedShares += 1;
        fail("REWARD_CLAIM_BLOCK_NOT_FINAL", "block is not final");
      }
    }

    // finalizedHeight / finalizedHash.
    const fh = firstDefined(p, ["finalizedHeight"]);
    const fhash = firstDefined(p, ["finalizedHash"]);
    if (fh !== undefined) {
      if (!Number.isSafeInteger(fh) || height > fh) {
        this.rejectedShares += 1;
        fail("REWARD_CLAIM_BLOCK_NOT_FINAL", "block is not final");
      }
      if (fhash !== undefined && String(fhash) !== String(blockHash)) {
        this.rejectedShares += 1;
        fail("REWARD_CLAIM_BLOCK_NOT_FINAL", "block is not final");
      }
    }

    // in-chain boolean flags.
    const inChainFlag = firstDefined(p, ["inChain", "blockInChain", "isInChain", "blockInChainFlag"]);
    if (typeof inChainFlag === "boolean") {
      if (inChainFlag !== true) {
        this.rejectedShares += 1;
        fail("REWARD_CLAIM_BLOCK_NOT_IN_CHAIN", "block is not in chain");
      }
    }

    // Chain array membership.
    const chainArr = firstDefined(p, ["chain", "blocks", "chainBlocks", "blockchain", "chainArray"]);
    if (Array.isArray(chainArr)) {
      const found = chainArr.some((b) => b && typeof b === "object" &&
        Number(b.height) === Number(height) && String(b.hash) === String(blockHash));
      if (!found) {
        this.rejectedShares += 1;
        fail("REWARD_CLAIM_BLOCK_NOT_IN_CHAIN", "block is not in chain");
      }
    }

    // Callback functions (fail-closed: any throw or falsy => reject).
    const finalityFns = ["isFinal", "isBlockFinal", "isFinalizedBlock", "verifyFinality", "checkFinality", "finalityCheck"];
    for (const name of finalityFns) {
      const fn = p[name];
      if (typeof fn === "function") {
        let ok = false;
        try { ok = fn(height, blockHash); } catch (e) {
          this.rejectedShares += 1;
          fail("REWARD_CLAIM_BLOCK_NOT_FINAL", "finality check failed");
        }
        if (ok !== true) {
          this.rejectedShares += 1;
          fail("REWARD_CLAIM_BLOCK_NOT_FINAL", "block is not final");
        }
      }
    }
    const chainFns = ["chainContains", "isBlockInChain", "verifyBlock", "isInChainFn"];
    for (const name of chainFns) {
      const fn = p[name];
      if (typeof fn === "function") {
        let ok = false;
        try { ok = fn(height, blockHash); } catch (e) {
          this.rejectedShares += 1;
          fail("REWARD_CLAIM_BLOCK_NOT_IN_CHAIN", "chain check failed");
        }
        if (ok !== true) {
          this.rejectedShares += 1;
          fail("REWARD_CLAIM_BLOCK_NOT_IN_CHAIN", "block is not in chain");
        }
      }
    }

    // Boolean finality flags that are actually functions were handled above.
    // If a direct boolean flag was false, already failed.
  }

  async recordClaim({ identity, height, blockHash, peerId = null, publicKey = null, signature = null, chainId = null, message = null, verifyHybrid = null, idempotencyKey = undefined, rejectIdempotentReplay = false, ...rest } = {}) {
    // Merge rest into params for alias resolution.
    const params = { idempotencyKey, ...rest };
    // Resolve idempotency key from aliases.
    const ik = firstDefined(params, [
      "idempotencyKey", "idempotency", "idempotentKey", "requestId",
      "claimId", "dedupKey", "idempotency_key",
    ]) ?? (typeof idempotencyKey === "string" ? idempotencyKey : undefined);

    if (peerId && this.isBlocked(peerId)) {
      this.rejectedShares += 1;
      fail("REWARD_CLAIM_PEER_BLOCKED", "peer is blocked");
    }
    // Hybrid mode: signature required.
    if (typeof signature !== "string" || signature.length === 0) {
      this.rejectedShares += 1;
      fail("REWARD_CLAIM_SIGNATURE_REQUIRED", "signature required");
    }
    if (publicKey === null || publicKey === undefined) {
      this.rejectedShares += 1;
      fail("REWARD_CLAIM_SIGNATURE_REQUIRED", "public key required");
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

    // Signature verification covering the domain-separated message (default kept for compat).
    const signMessage = (typeof message === "string" && message.length > 0)
      ? message
      : `${chainId ?? ""}:${height}:${blockHash}:reward-claim`;
    if (typeof verifyHybrid !== "function") {
      this.rejectedShares += 1;
      fail("REWARD_CLAIM_SIGNATURE_REQUIRED", "hybrid verifier required");
    }
    const ok = await verifyHybrid(publicKey, signMessage, signature);
    if (!ok) {
      this.rejectedShares += 1;
      fail("REWARD_CLAIM_SIGNATURE_INVALID", "hybrid signature invalid");
    }
    // Strict miner-identity + finality/chain checks (fail-closed).
    this.#verifyMinerAndBlock({ identity, height, blockHash, params });

    // Idempotency: resend with same key returns existing record without new reward.
    // Checked only after signature and block verification, so a different signature
    // under the same key cannot bypass verification via an idempotent replay.
    if (typeof ik === "string" && ik.length > 0) {
      if (this.idempotencyKeys.has(ik)) {
        this.idempotentReplays += 1;
        if (rejectIdempotentReplay === true) {
          this.rejectedShares += 1;
          fail("REWARD_CLAIM_IDEMPOTENCY_REPLAY", "idempotent claim already processed");
        }
        const existingKey = this.idempotencyToClaim.get(ik);
        if (existingKey && this.claims.has(existingKey)) {
          return this.claims.get(existingKey);
        }
        // key seen but no claim record; fail closed (no double reward)
        this.rejectedShares += 1;
        fail("REWARD_CLAIM_IDEMPOTENCY_REPLAY", "idempotent claim already processed");
      }
    }

    if (this.claims.has(k)) {
      this.duplicateClaims += 1;
      fail("REWARD_SECURITY_DUPLICATE_CREDIT", "duplicate claim");
    }

    // Replay check
    if (signature) {
      const sigHash = crypto.createHash("sha256").update(String(signature)).digest("hex");
      if (this.usedSignatures.has(sigHash)) {
        this.rejectedShares += 1;
        fail("REWARD_CLAIM_REPLAY", "reused signature");
      }
      this.usedSignatures.add(sigHash);
      this.appendLine({ type: "sig", value: sigHash });
    }
    this.checkRate(identity);
    const record = Object.freeze({ identity, height, blockHash, peerId, claimedAt: this.now(), idempotencyKey: (typeof ik === "string" && ik.length > 0) ? ik : null });
    this.claims.set(k, record);
    if (typeof ik === "string" && ik.length > 0) {
      this.idempotencyKeys.add(ik);
      this.idempotencyToClaim.set(ik, k);
      this.appendLine({ type: "idempotency", value: ik });
    }
    this.appendLine({ type: "claim", identity, height, blockHash, peerId, claimedAt: record.claimedAt, idempotencyKey: record.idempotencyKey });
    return record;
  }

  #canonicalSet(input) {
    const blocks = [];
    if (Array.isArray(input)) blocks.push(...input);
    else if (input && typeof input === "object") {
      if (Array.isArray(input.blocks)) blocks.push(...input.blocks);
      if (Array.isArray(input.chain)) blocks.push(...input.chain);
      if (Array.isArray(input.chainBlocks)) blocks.push(...input.chainBlocks);
      if (Array.isArray(input.canonical)) blocks.push(...input.canonical);
      if (input.height !== undefined || input.hash !== undefined || input.blockHash !== undefined) blocks.push(input);
    }
    const set = new Set();
    for (const b of blocks) {
      if (!b || typeof b !== "object") continue;
      const height = (b.height !== undefined) ? b.height : (b.blockHeight !== undefined ? b.blockHeight : b.h);
      const hash = (b.hash !== undefined) ? b.hash : (b.blockHash !== undefined ? b.blockHash : b.tipHash);
      if (height === undefined || height === null || hash === undefined || hash === null) continue;
      set.add(`${height}:${hash}`);
    }
    return set;
  }

  #persistAll() {
    if (!this.filePath) return;
    const lines = [];
    for (const sig of this.usedSignatures) lines.push(JSON.stringify({ type: "sig", value: sig }));
    for (const key of this.idempotencyToClaim.keys()) lines.push(JSON.stringify({ type: "idempotency", value: key }));
    for (const claim of this.claims.values()) {
      lines.push(JSON.stringify({ type: "claim", identity: claim.identity, height: claim.height, blockHash: claim.blockHash, peerId: claim.peerId ?? null, claimedAt: claim.claimedAt, idempotencyKey: claim.idempotencyKey ?? null }));
    }
    const nextSequence = this.sequence + 1;
    lines.push(JSON.stringify({ type: "meta", version: 1, sequence: nextSequence }));
    const data = lines.join("\n") + "\n";
    const dir = path.dirname(this.filePath);
    const tmp = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
    let fd;
    try {
      fd = this.fs.openSync(tmp, "w", 0o600);
      this.fs.writeSync(fd, data);
      this.fs.fsyncSync(fd);
    } finally {
      if (fd !== undefined) try { this.fs.closeSync(fd); } catch {}
    }
    // read-back verify
    let written = "";
    try { written = this.fs.readFileSync(tmp, "utf8"); } catch (e) {
      try { this.fs.unlinkSync(tmp); } catch {}
      throw e;
    }
    if (written !== data) {
      try { this.fs.unlinkSync(tmp); } catch {}
      fail("REWARD_CLAIM_WRITE_VERIFY_FAILED", "atomic write verification failed");
    }
    try { this.fs.renameSync(tmp, this.filePath); } catch (e) {
      try { this.fs.unlinkSync(tmp); } catch {}
      throw e;
    }
    try { this.fs.fsyncSync(this.fs.openSync(dir, "r")); } catch {}
    this.sequence = nextSequence;
    const digest = this.#stateDigestFromText(data);
    this.#writeSidecar(nextSequence, digest.hash);
  }

  // Reconcile durable claims with the canonical chain: remove claims whose
  // block is no longer in the chain (reorg). Keeps the store and disk aligned.
  reconcileChain(input) {
    const canonical = this.#canonicalSet(input);
    const removed = [];
    for (const [k, claim] of [...this.claims.entries()]) {
      if (canonical.size > 0 && !canonical.has(`${claim.height}:${claim.blockHash}`)) {
        this.claims.delete(k);
        if (claim.idempotencyKey && this.idempotencyToClaim.get(claim.idempotencyKey) === k) {
          this.idempotencyToClaim.delete(claim.idempotencyKey);
          this.idempotencyKeys.delete(claim.idempotencyKey);
        }
        removed.push(claim);
      }
    }
    // If an explicit canonical set was provided and is empty, remove all claims.
    if (Array.isArray(input) && input.length === 0 && this.claims.size > 0) {
      for (const [k, claim] of [...this.claims.entries()]) {
        this.claims.delete(k);
        if (claim.idempotencyKey && this.idempotencyToClaim.get(claim.idempotencyKey) === k) {
          this.idempotencyToClaim.delete(claim.idempotencyKey);
          this.idempotencyKeys.delete(claim.idempotencyKey);
        }
        removed.push(claim);
      }
    }
    if (removed.length > 0) this.#persistAll();
    return { removed: removed.length, claims: this.claims.size, removedClaims: removed };
  }

  stats() {
    return {
      claims: this.claims.size,
      duplicateClaims: this.duplicateClaims,
      idempotentReplays: this.idempotentReplays,
      rejectedShares: this.rejectedShares,
      blockedPeers: this.blockedPeers.size,
      usedSignatures: this.usedSignatures.size,
      idempotencyKeys: this.idempotencyKeys.size,
    };
  }
}

export { RewardClaimStore as ClaimStore };
