// HSP-C classical prototype (research only).
// Builds on existing primitives only: SHA-256, HKDF-SHA256, CSPRNG, file-backed
// durable stores, monotonic anchors. No new cryptography. No consensus integration.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const HSP_C_VERSION = "0.1";
export const HSP_C_RESEARCH_ONLY = true;

const DOMAIN = "HSP-C-v1";
const H = (buf) => crypto.createHash("sha256").update(buf).digest();
const buf = (v) => Buffer.isBuffer(v) ? v : Buffer.from(String(v), "utf8");

export class HspCError extends Error {
  constructor(code, message) { super(message ?? code); this.name = "HspCError"; this.code = code; }
}
const fail = (code, message) => { throw new HspCError(code, message ?? code); };

const ALLOWED_SUITES = new Set(["ed25519+ml-dsa-65", "ml-kem-768+ml-dsa-65", "hybrid"]);

function hkdf(ikm, salt, info, length = 32) {
  return Buffer.from(crypto.hkdfSync("sha256", ikm, salt, info, length));
}

export class ConsumedSessionStore {
  constructor({ filePath = null, anchor = null } = {}) {
    this.filePath = filePath;
    this.anchor = anchor;
    this.consumed = new Set();
    this.rolledBack = false;
    this.load();
  }
  load() {
    if (this.filePath && fs.existsSync(this.filePath)) {
      const raw = fs.readFileSync(this.filePath, "utf8");
      for (const line of raw.split("\n")) {
        if (line.trim() === "") continue;
        try {
          const obj = JSON.parse(line);
          if (obj && typeof obj.type === "string" && obj.type === "consumed" && typeof obj.sessionId === "string") {
            this.consumed.add(obj.sessionId);
          }
        } catch {
          // ignore corrupt lines; fail-closed is handled by anchor check below
        }
      }
    }
    if (this.anchor && typeof this.anchor.read === "function") {
      (async () => {})();
    }
    // Synchronous anchor check if readSync available.
    if (this.anchor && typeof this.anchor.readSync === "function") {
      const cur = this.anchor.readSync();
      if (cur && this.consumed.size < cur.counter) this.rolledBack = true;
    }
  }
  async checkAnchor() {
    if (!this.anchor || typeof this.anchor.read !== "function") return;
    const cur = await this.anchor.read();
    if (cur && this.consumed.size < cur.counter) this.rolledBack = true;
  }
  isConsumed(sessionId) {
    if (this.rolledBack) return true; // fail closed
    return this.consumed.has(sessionId);
  }
  async consume(sessionId) {
    await this.checkAnchor();
    if (this.rolledBack) fail("HSP_C_ROLLBACK_DETECTED", "rollback detected");
    if (this.consumed.has(sessionId)) fail("HSP_C_SESSION_REPLAY", "session already consumed");
    this.consumed.add(sessionId);
    if (this.filePath) {
      const dir = path.dirname(this.filePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(this.filePath, JSON.stringify({ type: "consumed", sessionId, at: Date.now() }) + "\n", { mode: 0o600 });
    }
    if (this.anchor && typeof this.anchor.compareAndSet === "function") {
      const fingerprint = crypto.createHash("sha256").update([...this.consumed].sort().join(",")).digest("hex");
      const expected = (await this.anchor.read()) ?? null;
      const next = { counter: this.consumed.size, fingerprint };
      const ok = await this.anchor.compareAndSet(expected, next);
      if (ok !== true) fail("HSP_C_ANCHOR_CONFLICT", "anchor update failed");
    }
    return true;
  }
}

export class HspC {
  constructor({ consumedStore = null, algorithmSuite = "ed25519+ml-dsa-65", minHeight = 0 } = {}) {
    this.consumedStore = consumedStore ?? new ConsumedSessionStore({ filePath: null });
    this.algorithmSuite = algorithmSuite;
    if (!ALLOWED_SUITES.has(this.algorithmSuite)) fail("HSP_C_ALGORITHM_NOT_ALLOWED", "algorithm suite not allowed");
    this.sessions = new Map();
    this.pending = new Map(); // challenge T -> record
    this.maxHeight = minHeight;
    this.domain = DOMAIN;
  }

  registerSession({ sessionId, sessionKey, peerId, context = "" }) {
    if (typeof sessionId !== "string" || sessionId.length === 0) fail("HSP_C_SESSION_INVALID", "sessionId required");
    const key = Buffer.isBuffer(sessionKey) ? sessionKey : Buffer.from(String(sessionKey), "utf8");
    if (key.length < 16) fail("HSP_C_KEY_INVALID", "session key too short");
    if (typeof peerId !== "string" || peerId.length === 0) fail("HSP_C_PEER_INVALID", "peerId required");
    this.sessions.set(sessionId, { sessionId, sessionKey: key, peerId, context: String(context) });
    return { sessionId, registered: true };
  }

  issueChallenge({ sessionId, chainId, height, round = 0, peerId }) {
    const session = this.sessions.get(sessionId);
    if (!session) fail("HSP_C_UNKNOWN_SESSION", "unknown session");
    if (typeof peerId !== "string" || peerId !== session.peerId) fail("HSP_C_PEER_MISMATCH", "peer mismatch");
    if (!Number.isSafeInteger(height) || height < 0) fail("HSP_C_HEIGHT_INVALID", "height invalid");
    if (height < this.maxHeight) fail("HSP_C_HEIGHT_ROLLBACK", "height rollback");
    if (typeof chainId !== "string" || chainId.length === 0) fail("HSP_C_CONTEXT_INVALID", "chainId required");
    const R = crypto.randomBytes(32);
    const T = H(Buffer.concat([buf(this.domain), buf(sessionId), buf(chainId), Buffer.from(String(height)), Buffer.from(String(round)), R]));
    const S = hkdf(session.sessionKey, crypto.createHash("sha256").update(sessionId).digest(), buf(session.context || ""), 32);
    const C = H(Buffer.concat([buf(this.domain), buf(sessionId), T, S]));
    const record = { sessionId, chainId, height, round, peerId, T: T.toString("hex"), C: C.toString("hex"), S, consumed: false };
    this.pending.set(T.toString("hex"), record);
    this.maxHeight = Math.max(this.maxHeight, height);
    return { R: R.toString("hex"), T: T.toString("hex"), C: C.toString("hex") };
  }

  async verify({ sessionId, T, C, proof, peerId, height, round, chainId, algorithmSuite }) {
    // algorithm policy (fail-closed on downgrade)
    if (typeof algorithmSuite !== "string" || !ALLOWED_SUITES.has(algorithmSuite)) {
      fail("HSP_C_ALGORITHM_NOT_ALLOWED", "algorithm suite not allowed");
    }
    if (algorithmSuite !== this.algorithmSuite) {
      fail("HSP_C_ALGORITHM_DOWNGRADE", "algorithm downgrade or mismatch");
    }
    const session = this.sessions.get(sessionId);
    if (!session) fail("HSP_C_UNKNOWN_SESSION", "unknown session");
    if (peerId !== session.peerId) fail("HSP_C_PEER_MISMATCH", "peer mismatch");
    if (this.consumedStore.isConsumed(sessionId)) fail("HSP_C_SESSION_CONSUMED", "session already consumed");
    const tHex = typeof T === "string" ? T : Buffer.from(T).toString("hex");
    const record = this.pending.get(tHex);
    if (!record || record.sessionId !== sessionId) fail("HSP_C_UNKNOWN_CHALLENGE", "unknown challenge");
    if (record.consumed) fail("HSP_C_CHALLENGE_REPLAY", "challenge replay");
    if (record.chainId !== chainId || record.height !== height || record.round !== round) {
      fail("HSP_C_CONTEXT_MISMATCH", "network context mismatch");
    }
    if (!Number.isSafeInteger(height) || height < 0) fail("HSP_C_HEIGHT_INVALID", "height invalid");
    if (height < record.height) fail("HSP_C_HEIGHT_ROLLBACK", "height rollback");
    const S = hkdf(session.sessionKey, crypto.createHash("sha256").update(sessionId).digest(), buf(session.context || ""), 32);
    const Ccalc = H(Buffer.concat([buf(this.domain), buf(sessionId), Buffer.from(tHex, "hex"), S]));
    if (Ccalc.toString("hex") !== (typeof C === "string" ? C : Buffer.from(C).toString("hex"))) {
      fail("HSP_C_COMMITMENT_MISMATCH", "commitment mismatch");
    }
    const proofBuf = Buffer.isBuffer(proof) ? proof : (typeof proof === "string" ? Buffer.from(proof, "hex") : Buffer.from(proof));
    if (proofBuf.length !== S.length || !crypto.timingSafeEqual(proofBuf, S)) {
      fail("HSP_C_INVALID_PROOF", "invalid proof");
    }
    record.consumed = true;
    await this.consumedStore.consume(sessionId);
    return true;
  }
}

export { ConsumedSessionStore as HspCConsumedStore };