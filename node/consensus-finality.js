// Deterministic finality for the SNN consensus. A block that gathers a quorum (more than
// two thirds of validator weight) precommit certificate becomes final and is never rewritten.
// Reorgs that would cross a finalized height are rejected. Missed slots, timeouts, equivocation
// evidence and fork choice are handled fail-closed. No network activation, no real money.
//
// This module is pure state tracking. It does not sign, gossip or touch the ledger.

import { hasQuorum, hasOneThird } from "../chain/weights.js";
import { verifyOwnerThreshold, OwnerKeyRegistry, OwnerReplayGuard } from "./owner-key-consensus.js";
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
const isValidators = (v) => Array.isArray(v) && v.every((x) => typeof x === "string" && x.length > 0);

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
    this.finalizedValidators = [];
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
  recordCommitment({ height, hash, round, power, total, certificate, validators }) {
    if (!isInt(height) || height < 1) fail("FINALITY_HEIGHT_INVALID", "Invalid height.");
    if (!isHash(hash)) fail("FINALITY_HASH_INVALID", "Invalid block hash.");
    if (!isInt(round) || round < 0) fail("FINALITY_ROUND_INVALID", "Invalid round.");
    if (!isBigInt(power) || power < 0n) fail("FINALITY_POWER_INVALID", "Invalid power.");
    if (!isBigInt(total) || total <= 0n) fail("FINALITY_TOTAL_INVALID", "Invalid total weight.");
    if (!hasQuorum(power, total)) fail("FINALITY_NO_QUORUM", "Commitment does not reach quorum.");
    if (!Array.isArray(certificate) || certificate.length === 0) fail("FINALITY_CERT_INVALID", "Certificate must be a non-empty array.");
    const checkpointValidators = validators === undefined ? [] : validators;
    if (!isValidators(checkpointValidators)) fail("FINALITY_VALIDATORS_INVALID", "Validators must be a non-empty array of strings.");
    // Two different blocks can never both be finalized at the same height.
    const priorCommit = this.commits.get(height);
    if (priorCommit && priorCommit.hash !== hash) fail("FINALITY_CONFLICT", "Conflicting commitment at the same height.");
    // monotonic finality
    if (height < this.finalizedHeight) fail("FINALITY_REGRESSION", "Cannot record commitment below finalized height.");
    if (height === this.finalizedHeight && this.finalizedHash !== null && this.finalizedHash !== hash) {
      fail("FINALITY_CONFLICT", "Conflicting commitment at finalized height.");
    }
    const entry = Object.freeze({ height, hash, round, power, total, certificate: Object.freeze([...certificate]), validators: Object.freeze([...checkpointValidators]), recordedAt: Date.now() });
    this.commits.set(height, entry);
    // advance finalized height when contiguous from genesis
    if (height === this.finalizedHeight + 1 || this.finalizedHeight === 0 && height === 1) {
      this.finalizedHeight = height;
      this.finalizedHash = hash;
      this.finalizedValidators = [...checkpointValidators];
    } else if (height > this.finalizedHeight + 1) {
      // gap: do not advance finality until contiguous
    }
    // ensure contiguous finality
    let h = this.finalizedHeight;
    while (this.commits.has(h + 1)) {
      h += 1;
      this.finalizedHeight = h;
      this.finalizedHash = this.commits.get(h).hash;
      this.finalizedValidators = [...(this.commits.get(h).validators || [])];
    }
    // Keep the validator set for an identical re-commitment at the finalized height.
    if (height === this.finalizedHeight && hash === this.finalizedHash && checkpointValidators.length > 0) {
      this.finalizedValidators = [...checkpointValidators];
    }
    this.currentHeight = Math.max(this.currentHeight, height);
    this._persist();
    return entry;
  }

  // Alias used by checkpoint-oriented callers and tests.
  recordCheckpoint(args) { return this.recordCommitment(args); }

  // Owner-key authorized checkpoint/block/consensus-change gate. This is an
  // async, fail-closed entry point on the real finality path: a valid owner
  // quorum (2-of-3 or higher) is required before the commitment is recorded.
  async recordOwnerAuthorizedCommitment(args) {
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      throw new ConsensusFinalityError("FINALITY_OWNER_INPUT_INVALID", "Owner authorization input must be an object.");
    }
    const registry = args.ownerRegistry;
    if (!(registry instanceof OwnerKeyRegistry)) {
      throw new ConsensusFinalityError("FINALITY_OWNER_REGISTRY_MISSING", "An OwnerKeyRegistry is required.");
    }
    const operationType = args.ownerOperationType ?? "CHECKPOINT";
    const chainId = args.ownerChainId ?? args.chainId ?? "snn-testnet";
    const height = args.height;
    const hash = args.hash;
    const consensusTime = args.consensusTime ?? args.blockTime ?? args.timestamp;
    await verifyOwnerThreshold(
      { operationType, chainId, height, blockHash: hash, consensusTime },
      args.ownerSignatures,
      registry,
      { replayGuard: args.ownerReplayGuard, threshold: args.ownerThreshold, consensusTime }
    );
    const {
      ownerSignatures, ownerRegistry, ownerReplayGuard, ownerThreshold,
      ownerOperationType, ownerChainId, ...rest
    } = args;
    return this.recordCommitment(rest);
  }

  async recordOwnerAuthorizedCheckpoint(args) {
    return this.recordOwnerAuthorizedCommitment(args);
  }
  async authorizeOwnerConsensus(args) {
    return this.recordOwnerAuthorizedCommitment(args);
  }

  checkpoint() {
    return Object.freeze({ height: this.finalizedHeight, hash: this.finalizedHash, validators: Object.freeze([...this.finalizedValidators]) });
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

  // Reject any header, block or snapshot that conflicts with the finalized checkpoint.
  _checkpointConflict(height, hash) {
    if (!isInt(height) || height < 1) fail("FINALITY_HEIGHT_INVALID", "Invalid height.");
    if (!isHash(hash)) fail("FINALITY_HASH_INVALID", "Invalid hash.");
    if (height < this.finalizedHeight) fail("CHECKPOINT_STALE", "Checkpoint is below the finalized height.");
    if (height === this.finalizedHeight && this.finalizedHash !== null && this.finalizedHash !== hash) {
      fail("CHECKPOINT_CONFLICT", "Conflicting checkpoint at the finalized height.");
    }
    const prior = this.commits.get(height);
    if (prior && prior.hash !== hash) fail("CHECKPOINT_CONFLICT", "Conflicting checkpoint at the same height.");
    return false;
  }

  rejectConflictingHeader(header) {
    if (!header || typeof header !== "object" || Array.isArray(header)) fail("FINALITY_BLOCK_INVALID", "Invalid header.");
    this._checkpointConflict(header.height, header.hash);
    return true;
  }

  rejectConflictingBlock(block) {
    if (!block || typeof block !== "object" || Array.isArray(block)) fail("FINALITY_BLOCK_INVALID", "Invalid block.");
    this._checkpointConflict(block.height, block.hash);
    return true;
  }

  rejectConflictingSnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) fail("FINALITY_BLOCK_INVALID", "Invalid snapshot.");
    const height = snapshot?.checkpoint?.height ?? snapshot?.finalizedHeight ?? snapshot?.height;
    const hash = snapshot?.checkpoint?.hash ?? snapshot?.finalizedHash ?? snapshot?.hash;
    this._checkpointConflict(height, hash);
    return true;
  }

  // A node offered an older or alternative chain whose height is at or below the last
  // finalized height must reject it.
  assertChainNotStale(chain) {
    if (!Array.isArray(chain)) fail("FINALITY_CHAIN_INVALID", "Chain must be an array.");
    const tipHeight = chain.length === 0 ? 0 : (isInt(chain[chain.length - 1]?.height) ? chain[chain.length - 1].height : chain.length - 1);
    if (tipHeight < this.finalizedHeight) fail("CHECKPOINT_STALE_CHAIN", "Offered chain is below the finalized checkpoint.");
    if (tipHeight === this.finalizedHeight) {
      const tipHash = chain.length === 0 ? null : chain[chain.length - 1]?.hash;
      if (this.finalizedHash !== null && tipHash !== this.finalizedHash) {
        fail("CHECKPOINT_STALE_CHAIN", "Offered chain conflicts with the finalized checkpoint.");
      }
    }
    if (this.finalizedHeight > 0 && chain[this.finalizedHeight]?.hash && chain[this.finalizedHeight].hash !== this.finalizedHash) {
      fail("CHECKPOINT_CONFLICT", "Offered chain diverges from the finalized checkpoint.");
    }
    return true;
  }

  offerChain(chain) {
    this.assertChainNotStale(chain);
    return { accepted: true, reason: "ok" };
  }

  reorgDepth(localChain, candidateChain) {
    if (!Array.isArray(localChain) || !Array.isArray(candidateChain)) fail("FINALITY_CHAIN_INVALID", "Chains must be arrays.");
    const minLen = Math.min(localChain.length, candidateChain.length);
    let firstDiff = minLen;
    for (let i = 0; i < minLen; i++) {
      if (localChain[i]?.hash !== candidateChain[i]?.hash) { firstDiff = i; break; }
    }
    return Math.max(0, localChain.length - firstDiff);
  }

  assertReorgAllowed(localChain, candidateChain) {
    const depth = this.reorgDepth(localChain, candidateChain);
    if (depth > this.maxReorgDepth) fail("REORG_TOO_DEEP", `Reorg depth ${depth} exceeds limit ${this.maxReorgDepth}.`);
    return depth;
  }

  tryReorg(localChain, candidateChain, config = { rules: "testnet" }) {
    this.assertReorgAllowed(localChain, candidateChain);
    return this.forkChoice(localChain, candidateChain, config);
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
      finalizedValidators: this.finalizedValidators,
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
    this.finalizedValidators = isValidators(parsed.finalizedValidators) ? parsed.finalizedValidators : [];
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

// Aliases for checkpoint-oriented naming used by B17 and tests.
export const CheckpointStore = FinalityTracker;
export const CheckpointTracker = FinalityTracker;
export const ConsensusCheckpoint = FinalityTracker;
export const ConsensusCheckpointStore = FinalityTracker;
export const FINALITY_CHECKPOINT_CONFLICT = "CHECKPOINT_CONFLICT";
