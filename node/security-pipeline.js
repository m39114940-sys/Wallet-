// Unified security pipeline for every SmartNode inbound boundary.
//
// One fixed order, one place to see what is actually wired:
//   size -> rate/quota -> envelope -> signature -> reputation -> handler
//
// This module orchestrates the existing primitives only (message limits,
// rate/quota limiters, protocol envelope, hybrid/PQ signature verification,
// peer reputation, DDoS guard). It does not invent cryptography or change
// consensus, Genesis or economy constants.

import { assertMessageSize } from "./p2p-message-limits.js";
import { offenseCodeForViolation } from "./peer-reputation.js";
import { verifyHybridSignature, decodeHybridSignatureEnvelope } from "../chain/pqc/hybrid-signature.js";

export const SECURITY_STAGE_ORDER = Object.freeze([
  "size",
  "rate",
  "envelope",
  "signature",
  "reputation",
  "handler",
]);

export class SecurityPipelineError extends Error {
  constructor(stage, code, message, extra = {}) {
    super(message ?? code);
    this.name = "SecurityPipelineError";
    this.stage = stage;
    this.code = code;
    this.ban = extra.ban ?? null;
  }
}

function incCounter(counter) {
  if (counter && typeof counter === "object") counter.count = (counter.count ?? 0) + 1;
}

function normalizeLimits(limits = {}) {
  const base = {
    maxMessageBytes: limits.maxMessageBytes ?? 1_000_000,
  };
  return base;
}

function hexToBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (Buffer.isBuffer(value)) return new Uint8Array(value);
  if (typeof value === "string") {
    if (!/^[0-9a-fA-F]+$/.test(value)) return null;
    if (value.length % 2 !== 0) return null;
    try { return Uint8Array.from(Buffer.from(value, "hex")); } catch { return null; }
  }
  if (Array.isArray(value)) {
    try { return new Uint8Array(value); } catch { return null; }
  }
  return null;
}

export class SecurityPipeline {
  constructor(options = {}) {
    this.name = typeof options.name === "string" && options.name.length > 0 ? options.name : "security";
    this.now = typeof options.now === "function" ? options.now : () => Date.now();
    this.limits = normalizeLimits(options.limits);
    this.reputation = options.reputation ?? null;
    this.peerGuard = options.peerGuard ?? null;
    this.envelopeGuard = options.envelopeGuard ?? null;
    this.quota = options.quota ?? null;
    this.ddosGuard = options.ddosGuard ?? null;
    this.requirePostQuantum = options.requirePostQuantum === true;
    this.maxInflight = Number.isSafeInteger(options.maxInflight) && options.maxInflight > 0 ? options.maxInflight : 0;
    this.maxInflightPerPeer = Number.isSafeInteger(options.maxInflightPerPeer) && options.maxInflightPerPeer > 0 ? options.maxInflightPerPeer : this.maxInflight;
    this.inflightByPeer = new Map();
    this.inflightTotal = 0;
    this.requireEnvelope = options.requireEnvelope === true;
    this.counters = {
      requests: 0,
      accepted: 0,
      rejected: 0,
      byStage: Object.fromEntries(SECURITY_STAGE_ORDER.map((stage) => [stage, 0])),
      byCode: {},
    };
  }

  #recordRejection(stage, code) {
    this.counters.rejected += 1;
    this.counters.byStage[stage] = (this.counters.byStage[stage] ?? 0) + 1;
    if (typeof code === "string" && code.length > 0) {
      this.counters.byCode[code] = (this.counters.byCode[code] ?? 0) + 1;
    }
  }

  #recordOffense(context, code) {
    const offense = offenseCodeForViolation(code);
    if (!offense || !this.reputation) return;
    const peerId = (typeof context?.reputationId === "string" && context.reputationId.length > 0)
      ? context.reputationId
      : (typeof context?.peerId === "string" ? context.peerId : null);
    if (!peerId) return;
    try { this.reputation.recordOffense(peerId, offense, this.now()); } catch { /* never break handler */ }
  }

  #runSize(context) {
    if (context?.skipSize === true) return;
    if (context?.size === undefined) return;
    const limit = Number.isSafeInteger(context?.sizeLimit) && context.sizeLimit > 0
      ? context.sizeLimit
      : this.limits.maxMessageBytes;
    assertMessageSize(context.size, limit);
  }

  #runRate(context) {
    if (context?.skipRate === true) return;
    const checks = Array.isArray(context?.rateChecks) ? context.rateChecks : [];
    for (const check of checks) {
      if (!check || typeof check.allow !== "function") {
        throw new SecurityPipelineError("rate", "P2P_RATE_LIMIT_UNAVAILABLE", "Rate check unavailable.");
      }
      const allowed = check.allow();
      if (!allowed) {
        const code = typeof check.code === "string" ? check.code : "RATE_LIMITED";
        throw new SecurityPipelineError("rate", code, code);
      }
    }
    if (context?.quota && this.quota) {
      const identity = typeof context.quota.identity === "string" ? context.quota.identity : context?.peerId;
      const route = typeof context.quota.route === "string" ? context.quota.route : "default";
      const result = this.quota.check(identity, route, this.now());
      if (!result || result.ok !== true) {
        const code = (result && typeof result.code === "string") ? result.code : "P2P_IDENTITY_RATE_LIMITED";
        throw new SecurityPipelineError("rate", code, code);
      }
    }
    if (this.ddosGuard && context?.peerId && context?.ddos !== false) {
      const size = Number.isSafeInteger(context?.ddosSize) ? context.ddosSize : 0;
      const allowed = this.ddosGuard.allow(context.peerId, size);
      if (!allowed) {
        const code = this.ddosGuard.lastReason === "message_too_large"
          ? (typeof context?.sizeCode === "string" ? context.sizeCode : "P2P_MESSAGE_TOO_LARGE")
          : (typeof context?.rateCode === "string" ? context.rateCode : "RATE_LIMITED");
        throw new SecurityPipelineError("rate", code, code);
      }
    }
  }

  async #runEnvelope(context) {
    const needsEnvelope = context?.envelope !== undefined || this.requireEnvelope || context?.requireEnvelope === true;
    if (!needsEnvelope) return;
    if (context?.envelope === undefined) {
      throw new SecurityPipelineError("envelope", "ENVELOPE_REQUIRED", "Signed envelope is required.");
    }
    if (!this.envelopeGuard || typeof this.envelopeGuard.accept !== "function") {
      throw new SecurityPipelineError("envelope", "ENVELOPE_GUARD_UNAVAILABLE", "Envelope verifier unavailable.");
    }
    const publicKeyHex = typeof context?.publicKeyHex === "string" ? context.publicKeyHex : null;
    const verified = await this.envelopeGuard.accept(context.envelope, {
      publicKeyHex,
      now: this.now(),
    });
    if (context?.peerId !== undefined && context?.peerId !== null &&
        typeof verified?.peerId === "string" && verified.peerId !== context.peerId) {
      throw new SecurityPipelineError("envelope", "ENVELOPE_PEER_MISMATCH", "Envelope peer does not match.");
    }
    context.verifiedEnvelope = verified;
  }

  async #runSignature(context) {
    const needsPostQuantum = this.requirePostQuantum || context?.requirePostQuantum === true;
    if (needsPostQuantum) {
      const pq = context?.postQuantum;
      if (!pq || typeof pq !== "object") {
        const code = typeof context?.missingPqCode === "string" ? context.missingPqCode : "POST_QUANTUM_SIGNATURE_REQUIRED";
        throw new SecurityPipelineError("signature", code, code);
      }
      const rawSig = pq.signature ?? pq.sig;
      const rawEd = pq.ed25519PublicKey ?? pq.edPublicKey;
      const rawMl = pq.mldsa65PublicKey ?? pq.mlPublicKey;
      if (rawSig === null || rawSig === undefined || rawEd === null || rawEd === undefined || rawMl === null || rawMl === undefined) {
        const code = typeof context?.missingPqCode === "string" ? context.missingPqCode : "POST_QUANTUM_SIGNATURE_REQUIRED";
        throw new SecurityPipelineError("signature", code, code);
      }
      const edBytes = hexToBytes(rawEd);
      const mlBytes = hexToBytes(rawMl);
      const sigBytes = hexToBytes(rawSig);
      if (!edBytes || !mlBytes || !sigBytes) {
        const code = typeof context?.invalidPqCode === "string" ? context.invalidPqCode : "POST_QUANTUM_SIGNATURE_REQUIRED";
        throw new SecurityPipelineError("signature", code, code);
      }
      let message = null;
      if (pq.message !== undefined) {
        try { message = typeof pq.message === "string" ? pq.message : JSON.stringify(pq.message); } catch { message = String(pq.message); }
      }
      let ok = false;
      try {
        const decoded = decodeHybridSignatureEnvelope(sigBytes);
        if (message !== null && Buffer.from(decoded.payload).toString("utf8") !== message) {
          ok = false;
        } else {
          ok = verifyHybridSignature(sigBytes, edBytes, mlBytes, { enabled: true }) === true;
        }
      } catch {
        ok = false;
      }
      if (!ok) {
        const code = typeof context?.invalidPqCode === "string" ? context.invalidPqCode : "HYBRID_SIGNATURE_INVALID";
        throw new SecurityPipelineError("signature", code, code);
      }
      return;
    }
    if (typeof context?.verifySignature === "function") {
      const ok = await context.verifySignature();
      if (ok !== true) {
        const code = typeof context?.signatureCode === "string" ? context.signatureCode : "SIGNATURE_INVALID";
        throw new SecurityPipelineError("signature", code, code);
      }
    }
  }

  #runReputation(context) {
    if (typeof context?.peerGuardId === "string" && context.peerGuardId.length > 0 && this.peerGuard) {
      if (typeof this.peerGuard.isBanned === "function" && this.peerGuard.isBanned(context.peerGuardId)) {
        throw new SecurityPipelineError("reputation", "PEER_GUARD_BANNED", "Peer is banned.");
      }
    }
    if (this.reputation && typeof this.reputation.isBanned === "function" && typeof context?.peerId === "string" && context.peerId.length > 0) {
      if (this.reputation.isBanned(context.peerId, this.now())) {
        const ban = typeof this.reputation.banInfo === "function" ? this.reputation.banInfo(context.peerId, this.now()) : null;
        throw new SecurityPipelineError("reputation", "PEER_BANNED", "Peer is banned.", { ban });
      }
    }
    if (context?.ddosGuardCheck === true) {
      // reserved for explicit DDoS checks outside the rate stage
    }
  }

  async run(context = {}, handler, options = {}) {
    const start = typeof options.startStage === "string" ? options.startStage : "size";
    const startIndex = Math.max(0, SECURITY_STAGE_ORDER.indexOf(start));
    const ctx = context ?? {};
    this.counters.requests += 1;
    // B146: bounded concurrent in-flight requests. Fail closed under a flood.
    const peerKey = (typeof ctx?.peerId === "string" && ctx.peerId.length > 0) ? ctx.peerId : "unknown";
    let inflightAcquired = false;
    if (this.maxInflight > 0) {
      const perPeer = this.inflightByPeer.get(peerKey) ?? 0;
      if (perPeer >= this.maxInflightPerPeer || this.inflightTotal >= this.maxInflight) {
        const code = "P2P_PEER_INFLIGHT_LIMIT";
        this.#recordRejection("rate", code);
        this.#recordOffense(ctx, code);
        throw new SecurityPipelineError("rate", code, code);
      }
      this.inflightByPeer.set(peerKey, perPeer + 1);
      this.inflightTotal += 1;
      inflightAcquired = true;
    }
    let currentStage = SECURITY_STAGE_ORDER[startIndex];
    try {
      for (let i = startIndex; i < SECURITY_STAGE_ORDER.length; i += 1) {
        const stage = SECURITY_STAGE_ORDER[i];
        currentStage = stage;
        if (stage === "handler") {
          const result = await (typeof handler === "function" ? handler(ctx) : undefined);
          this.counters.accepted += 1;
          return result;
        }
        this.counters.byStage[stage] = this.counters.byStage[stage] ?? 0;
        if (stage === "size") await this.#runSize(ctx);
        else if (stage === "rate") await this.#runRate(ctx);
        else if (stage === "envelope") await this.#runEnvelope(ctx);
        else if (stage === "signature") await this.#runSignature(ctx);
        else if (stage === "reputation") await this.#runReputation(ctx);
      }
      this.counters.accepted += 1;
    } catch (error) {
      const code = (error && typeof error.code === "string") ? error.code : "SECURITY_REJECTED";
      const stage = currentStage;
      if (stage !== "handler") this.#recordRejection(stage, code);
      else this.#recordRejection("handler", code);
      this.#recordOffense(ctx, code);
      if (!(error instanceof SecurityPipelineError)) {
        throw new SecurityPipelineError(stage, code, error?.message ?? code, { ban: error?.ban });
      }
      throw error;
    } finally {
      if (inflightAcquired) {
        const cur = this.inflightByPeer.get(peerKey) ?? 0;
        if (cur <= 1) this.inflightByPeer.delete(peerKey);
        else this.inflightByPeer.set(peerKey, cur - 1);
        if (this.inflightTotal > 0) this.inflightTotal -= 1;
      }
    }
  }

  runFrom(startStage, context = {}, handler, options = {}) {
    const opts = (options && typeof options === "object") ? { ...options } : {};
    if (typeof startStage === "string" && startStage.length > 0) opts.startStage = startStage;
    return this.run(context, handler, opts);
  }

  runFromSync(startStage, context = {}, handler, options = {}) {
    const opts = (options && typeof options === "object") ? { ...options } : {};
    if (typeof startStage === "string" && startStage.length > 0) opts.startStage = startStage;
    return this.runSync(context, handler, opts);
  }

  runSync(context = {}, handler, options = {}) {
    const start = typeof options.startStage === "string" ? options.startStage : "size";
    const startIndex = Math.max(0, SECURITY_STAGE_ORDER.indexOf(start));
    const ctx = context ?? {};
    this.counters.requests += 1;
    let currentStage = SECURITY_STAGE_ORDER[startIndex];
    try {
      for (let i = startIndex; i < SECURITY_STAGE_ORDER.length; i += 1) {
        const stage = SECURITY_STAGE_ORDER[i];
        currentStage = stage;
        if (stage === "handler") {
          const result = typeof handler === "function" ? handler(ctx) : undefined;
          this.counters.accepted += 1;
          return result;
        }
        this.counters.byStage[stage] = this.counters.byStage[stage] ?? 0;
        if (stage === "size") this.#runSize(ctx);
        else if (stage === "rate") this.#runRate(ctx);
        else if (stage === "envelope") { /* async stage not available synchronously */ }
        else if (stage === "signature") { /* async stage not available synchronously */ }
        else if (stage === "reputation") this.#runReputation(ctx);
      }
      this.counters.accepted += 1;
    } catch (error) {
      const code = (error && typeof error.code === "string") ? error.code : "SECURITY_REJECTED";
      const stage = currentStage;
      if (stage !== "handler") this.#recordRejection(stage, code);
      else this.#recordRejection("handler", code);
      this.#recordOffense(ctx, code);
      if (!(error instanceof SecurityPipelineError)) {
        throw new SecurityPipelineError(stage, code, error?.message ?? code, { ban: error?.ban });
      }
      throw error;
    }
  }

  checkQuota(identity, route, now) {
    if (!this.quota) return { ok: true };
    const t = Number.isSafeInteger(now) ? now : this.now();
    const result = this.quota.check(identity, route, t);
    return result;
  }

  verifyEnvelope(context) {
    const ctx = { ...context, envelope: context?.envelope };
    return this.#runEnvelope(ctx).then(() => ctx.verifiedEnvelope);
  }

  verifySignature(context) {
    return this.#runSignature(context);
  }

  report() {
    return {
      name: this.name,
      active: true,
      order: SECURITY_STAGE_ORDER.slice(),
      protections: {
        size: true,
        rate: true,
        envelope: typeof this.envelopeGuard?.accept === "function",
        postQuantum: this.requirePostQuantum,
        reputation: this.reputation !== null,
        peerGuard: this.peerGuard !== null,
        ddosGuard: this.ddosGuard !== null,
        quota: this.quota !== null,
      },
      counters: {
        requests: this.counters.requests,
        accepted: this.counters.accepted,
        rejected: this.counters.rejected,
        byStage: { ...this.counters.byStage },
        byCode: { ...this.counters.byCode },
      },
      limits: { ...this.limits },
    };
  }
}

export function createSecurityPipeline(options = {}) {
  return new SecurityPipeline(options);
}
