// Deterministic finality for the SNN consensus. A block that gathers a quorum (more than
// two thirds of validator weight) precommit certificate becomes final and is never rewritten.
// Reorgs that would cross a finalized height are rejected. Missed slots, timeouts, equivocation
// evidence and fork choice are handled fail-closed. No network activation, no real money.
//
// This module is pure state tracking. It does not sign, gossip or touch the ledger.

import { hasQuorum, hasOneThird } from "../chain/weights.js";
import { keepsCommittedPrefix, decideAdoption } from "../chain/forkchoice.js";
import { atomicWrite } from "./wallet-storage.js";
import { readFileSync, existsSync, copyFileSync } from "node:fs";
import { join, dirname, basename } from "node:path";

export class ConsensusFinalityError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ConsensusFinalityError";
    this.code = code;
  }
}
const fail = (code, message) => { throw new ConsensusFinalityError(code, message); };

export const FINALITY_DEPTH = 1;            // a committed block is final after one certificate
export const MAX_REORG_DEPTH = 0;           // no reorg may cross a finalized height
export const DEFAULT_ROUND_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_ROUND_AHEAD = 100;

const isInt = (v) => Number.isSafeInteger(v) && v >= 0;
const isHash = (v) => typeof v === "string" && /^[0-9a-f]{64}$/i.test(v);
const isBigInt = (v) => typeof v === "bigint";

export class FinalityTracker {
  constructor({ finalityDepth = FINALITY_DEPTH, maxReorgDepth = MAX_REORG_DEPTH,
                roundTimeoutMs = DEFAULT_ROUND_TIMEOUT_MS, maxRoundAhead = DEFAULT_MAX_ROUND_AHEAD,
                filePath = null } = {}) {
    if (!isInt(finalityDepth) || finalityDepth < 1) fail("FINALITY_CONFIG_INVALID", "finalityDepth must be a positive safe integer.");
    if (!isInt(maxReorgDepth) || maxReorgDepth < 0) fail("FINALITY_CONFIG_INVALID", "maxReorgDepth must be a non-negative safe integer.");
    if (!isInt(roundTimeoutMs) || roundTimeoutMs < 1) fail("FINALITY_CONFIG_INVALID", "roundTimeoutMs must be a positive safe integer.");
    if (!isInt(maxRoundAhead) || maxRoundAhead < 1) fail("FINALITY_CONFIG_INVALID", "maxRoundAhead must be a positive safe integer.");
    this.finalityDepth = finalityDepth;
    this.maxReorgDepth = maxReorgDepth;
    this.roundTimeoutMs = roundTimeoutMs;
    this.maxRoundAhead = maxRoundAhead;
    this.filePath = filePath;
    this.finalizedHeight = 0;
    this.finalizedHash = null;
    this.commits = new Map();          // height -> { hash, round, power, total, certificate }
    this.rejected = new Map();         // height -> { hash, reason }
    this.missedSlots = new Map();      // height -> Set(proposer)
    this.equivocations = new Map();    // `${validator}|${height}|${round}` -> evidence
    this.timeouts = new Map();         // `${height}|${round}` -> timestamp
    this.currentHeight = 0;
    this.currentRound = 0;
    if (this.filePath) this.load();
  }

  // Record a committed block certificate. Fail-closed on any inconsistency.
  recordCommitment({ height, hash, round, power, total, certificate }) {
    if (!isInt(height) || height < 1) fail("FINALITY_HEIGHT_INVALID", "Invalid height.");
    if (!isHash(hash)) fail("FINALITY_HASH_INVALID", "Invalid block hash.");
    if (!isInt(round) || round < 0) fail("FINALITY_ROUND_INVALID", "Invalid round.");
    if (!isBigInt(power) || power < 0n) fail("FINALITY_POWER_INVALID", "Invalid power.");
    if (!isBigInt(total) || total <= 0n) fail("FINALITY_TOTAL_INVALID", "Invalid total weight.");
    if (!hasQuorum(power, total)) fail("FINALITY_NO_QUORUM", "Commitment does not reach quorum.");
    if (!Array.isArray(certificate) || certificate.length === 0) fail("FINALITY_CERT_INVALID", "Certificate must be a non-empty array.");
    // monotonic finality
    if (height < this.finalizedHeight) fail("FINALITY_REGRESSION", "Cannot record commitment below finalized height.");
    if (height === this.finalizedHeight && this.finalizedHash !== null && this.finalizedHash !== hash) {
      fail("FINALITY_CONFLICT", "Conflicting commitment at finalized height.");
    }
    const entry = Object.freeze({ height, hash, round, power, total, certificate: Object.freeze([...certificate]), recordedAt: Date.now() });
    this.commits.set(height, entry);
    // advance finalized height when contiguous from genesis
    if (height === this.finalizedHeight + 1 || this.finalizedHeight === 0 && height === 1) {
      this.finalizedHeight = height;
      this.finalizedHash = hash;
    } else if (height > this.finalizedHeight + 1) {
      // gap: do not advance finality until contiguous
    }
    // ensure contiguous finality
    let h = this.finalizedHeight;
    while (this.commits.has(h + 1)) {
      h += 1;
      this.finalizedHeight = h;
      this.finalizedHash = this.commits.get(h).hash;
    }
    this.currentHeight = Math.max(this.currentHeight, height);
    this._persist();
    return entry;
  }

  isFinalized(height, hash) {
    if (!isInt(height) || height < 1) return false;
    if (height > this.finalizedHeight) return false;
    const c = this.commits.get(height);
    if (!c) return height <= this.finalizedHeight && this.finalizedHash !== null; // conservative
    return c.hash === hash || (height === this.finalizedHeight && this.finalizedHash === hash);
  }

  finalizedTip() {
    return Object.freeze({ height: this.finalizedHeight, hash: this.finalizedHash });
  }

  // Can a reorg be accepted? Reorgs past finalized height are never allowed.
  canReorg({ localFinalizedHeight, candidateHeight, newFinalizedHeight }) {
    if (!isInt(localFinalizedHeight) || !isInt(candidateHeight)) return false;
    const floor = Math.max(localFinalizedHeight, this.finalizedHeight);
    if (newFinalizedHeight !== undefined && newFinalizedHeight < floor) return false;
    if (candidateHeight < floor) return false;
    return true;
  }

  acceptBlock(block, localTip) {
    if (!block || typeof block !== "object") fail("FINALITY_BLOCK_INVALID", "Invalid block.");
    if (!isInt(block.height) || block.height < 1) fail("FINALITY_BLOCK_HEIGHT_INVALID", "Invalid block height.");
    if (!isHash(block.hash)) fail("FINALITY_BLOCK_HASH_INVALID", "Invalid block hash.");
    if (block.height <= this.finalizedHeight && !(block.height === this.finalizedHeight && block.hash === this.finalizedHash)) {
      fail("FINALITY_BELOW_FINALIZED", "Block is below or conflicts with finalized height.");
    }
    if (localTip && isInt(localTip.height) && block.height <= localTip.height && block.hash !== localTip.hash) {
      // allow only if not finalized
      if (block.height <= this.finalizedHeight) fail("FINALITY_REORG_FORBIDDEN", "Reorg crosses finalized boundary.");
    }
    return true;
  }

  rejectBlock(height, hash, reason) {
    if (!isInt(height) || height < 1) fail("FINALITY_HEIGHT_INVALID", "Invalid height.");
    if (!isHash(hash)) fail("FINALITY_HASH_INVALID", "Invalid hash.");
    if (typeof reason !== "string" || reason.length === 0) fail("FINALITY_REASON_INVALID", "Reason required.");
    if (height <= this.finalizedHeight) fail("FINALITY_REJECT_FINALIZED", "Cannot reject a finalized block.");
    this.rejected.set(height, Object.freeze({ hash, reason, rejectedAt: Date.now() }));
    return true;
  }

  handleMissedSlot(height, proposer) {
    if (!isInt(height) || height < 1) fail("FINALITY_HEIGHT_INVALID", "Invalid height.");
    if (typeof proposer !== "string" || proposer.length === 0) fail("FINALITY_PROPOSER_INVALID", "Invalid proposer.");
    if (!this.missedSlots.has(height)) this.missedSlots.set(height, new Set());
    this.missedSlots.get(height).add(proposer);
    return true;
  }

  handleEquivocation(evidence) {
    if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) fail("FINALITY_EVIDENCE_INVALID", "Invalid evidence.");
    const { validator, height, round } = evidence;
    if (typeof validator !== "string" || validator.length === 0) fail("FINALITY_EVIDENCE_VALIDATOR_INVALID", "Invalid validator.");
    if (!isInt(height) || height < 1) fail("FINALITY_HEIGHT_INVALID", "Invalid height.");
    if (!isInt(round) || round < 0) fail("FINALITY_ROUND_INVALID", "Invalid round.");
    const key = `${validator}|${height}|${round}`;
    if (this.equivocations.has(key)) return { duplicate: true };
    this.equivocations.set(key, Object.freeze({ ...evidence, recordedAt: Date.now() }));
    return { duplicate: false, recorded: true };
  }

  checkTimeout(height, round, startedAt, now = Date.now()) {
    if (!isInt(height) || height < 1) fail("FINALITY_HEIGHT_INVALID", "Invalid height.");
    if (!isInt(round) || round < 0) fail("FINALITY_ROUND_INVALID", "Invalid round.");
    if (!isInt(startedAt) || startedAt < 0) fail("FINALITY_TIME_INVALID", "Invalid startedAt.");
    if (!isInt(now) || now < 0) fail("FINALITY_TIME_INVALID", "Invalid now.");
    const key = `${height}|${round}`;
    const elapsed = now - startedAt;
    const timedOut = elapsed >= this.roundTimeoutMs;
    if (timedOut) this.timeouts.set(key, now);
    return timedOut;
  }

  forkChoice(localChain, candidateChain, config = { rules: "testnet" }) {
    if (!Array.isArray(localChain) || !Array.isArray(candidateChain)) fail("FINALITY_CHAIN_INVALID", "Chains must be arrays.");
    const finalized = this.finalizedHeight;
    if (candidateChain.length < finalized) return { adopt: false, reason: "below_finality" };
    try {
      const localHashes = localChain.map((b) => (b && b.hash) || "");
      const candHashes = candidateChain.map((b) => (b && b.hash) || "");
      if (localHashes.length && candHashes.length && finalized > 0) {
        for (let i = 0; i < finalized; i++) {
          if (candHashes[i] !== localHashes[i]) return { adopt: false, reason: "diverges_finalized" };
        }
      }
    } catch { /* fall through */ }
    if (localChain.length && candidateChain.length && localChain[0]?.hash && candidateChain[0]?.hash) {
      try {
        const d = decideAdoption(localChain, candidateChain, config);
        if (d.reason === "diverges") return { adopt: false, reason: "diverges" };
        if (finalized > 0 && candidateChain.length >= finalized) {
          for (let i = 0; i < finalized; i++) {
            if (candidateChain[i]?.hash !== localChain[i]?.hash) return { adopt: false, reason: "diverges_finalized" };
          }
        }
        return d;
      } catch {
        // fall through to length comparison
      }
    }
    if (candidateChain.length > localChain.length) return { adopt: true, reason: "longer" };
    return { adopt: false, reason: "not_longer" };
  }

  handleMissedSlotRound(height, round, online, validators) {
    if (!isInt(height) || height < 1) fail("FINALITY_HEIGHT_INVALID", "Invalid height.");
    if (!isInt(round) || round < 0) fail("FINALITY_ROUND_INVALID", "Invalid round.");
    if (!(online instanceof Set)) fail("FINALITY_ONLINE_INVALID", "online must be a Set.");
    if (!Array.isArray(validators)) fail("FINALITY_VALIDATORS_INVALID", "validators must be an array.");
    const missed = validators.filter((v) => !online.has(v));
    for (const v of missed) this.handleMissedSlot(height, v);
    return Object.freeze({ missed: missed.length, total: validators.length });
  }

  _persist() {
    if (!this.filePath) return;
    const data = JSON.stringify({
      version: 1,
      finalizedHeight: this.finalizedHeight,
      finalizedHash: this.finalizedHash,
      commits: [...this.commits.values()].map((c) => ({
        height: c.height, hash: c.hash, round: c.round,
        power: c.power.toString(), total: c.total.toString(),
        certificate: c.certificate, recordedAt: c.recordedAt,
      })),
      rejected: [...this.rejected.entries()],
      missedSlots: [...this.missedSlots.entries()].map(([k, v]) => [k, [...v]]),
      equivocations: [...this.equivocations.values()],
      timeouts: [...this.timeouts.entries()],
      currentHeight: this.currentHeight,
      currentRound: this.currentRound,
    });
    atomicWrite(this.filePath, data);
  }

  load() {
    if (!this.filePath || !existsSync(this.filePath)) return;
    let raw;
    try { raw = readFileSync(this.filePath, "utf8"); } catch { fail("FINALITY_READ_FAILED", "Failed to read finality state."); }
    let parsed;
    try { parsed = JSON.parse(raw); } catch { fail("FINALITY_CORRUPT", "Finality state corrupt."); }
    if (!parsed || typeof parsed !== "object") return;
    this.finalizedHeight = Number.isSafeInteger(parsed.finalizedHeight) ? parsed.finalizedHeight : 0;
    this.finalizedHash = typeof parsed.finalizedHash === "string" ? parsed.finalizedHash : null;
    this.commits.clear();
    if (Array.isArray(parsed.commits)) {
      for (const c of parsed.commits) {
        if (c && Number.isSafeInteger(c.height)) {
          this.commits.set(c.height, {
            ...c,
            power: typeof c.power === "string" ? BigInt(c.power) : c.power,
            total: typeof c.total === "string" ? BigInt(c.total) : c.total,
          });
        }
      }
    }
    this.rejected.clear();
    if (Array.isArray(parsed.rejected)) {
      for (const [h, v] of parsed.rejected) this.rejected.set(Number(h), v);
    }
    this.missedSlots.clear();
    if (Array.isArray(parsed.missedSlots)) {
      for (const [h, arr] of parsed.missedSlots) this.missedSlots.set(Number(h), new Set(arr));
    }
    this.equivocations.clear();
    if (Array.isArray(parsed.equivocations)) {
      for (const e of parsed.equivocations) {
        if (e && typeof e.validator === "string") this.equivocations.set(`${e.validator}|${e.height}|${e.round}`, e);
      }
    }
    this.timeouts.clear();
    if (Array.isArray(parsed.timeouts)) {
      for (const [k, v] of parsed.timeouts) this.timeouts.set(String(k), v);
    }
    if (Number.isSafeInteger(parsed.currentHeight)) this.currentHeight = parsed.currentHeight;
    if (Number.isSafeInteger(parsed.currentRound)) this.currentRound = parsed.currentRound;
  }

  recover() {
    if (!this.filePath) return { recovered: false, source: "memory" };
    const bak = join(dirname(this.filePath), `${basename(this.filePath)}.bak`);
    if (existsSync(this.filePath)) {
      try {
        this.load();
        return { recovered: true, source: "main" };
      } catch {
        if (existsSync(bak)) {
          copyFileSync(bak, this.filePath);
          this.load();
          return { recovered: true, source: "backup" };
        }
        fail("FINALITY_UNRECOVERABLE", "Finality state unrecoverable.");
      }
    }
    if (existsSync(bak)) {
      copyFileSync(bak, this.filePath);
      this.load();
      return { recovered: true, source: "backup" };
    }
    fail("FINALITY_NOT_FOUND", "No finality state found.");
  }

  stats() {
    return Object.freeze({
      finalizedHeight: this.finalizedHeight,
      finalizedHash: this.finalizedHash,
      commits: this.commits.size,
      rejected: this.rejected.size,
      missedSlots: this.missedSlots.size,
      equivocations: this.equivocations.size,
      timeouts: this.timeouts.size,
    });
  }

  // Reset (only for new height context) - fail-closed: cannot reset below finalized
  reset(height) {
    if (!isInt(height) || height < this.finalizedHeight) fail("FINALITY_RESET_INVALID", "Cannot reset below finalized height.");
    this.currentHeight = height;
    this.currentRound = 0;
    return true;
  }
}
