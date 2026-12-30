// Real hardening guard for stress/DDoS scenarios (research + runtime helper).
// All limits are configurable. Defaults are proposed values, not final.

export const STRESS_GUARD_DEFAULTS = Object.freeze({
  maxMessageBytes: 64 * 1024,
  maxMessagesPerPeerPerSec: 50,
  maxMessagesGlobalPerSec: 5000,
  maxConnectionsPerIp: 8,
  maxConnectionsGlobal: 1000,
  maxChurnPerIpPerSec: 5,
  eclipseThreshold: 32,
  cooldownMs: 5000,
});

export class StressGuardError extends Error {
  constructor(code, message) { super(message ?? code); this.name = "StressGuardError"; this.code = code; }
}
const fail = (code, message) => { throw new StressGuardError(code, message ?? code); };

function nowMs(now) { return typeof now === "function" ? now() : Date.now(); }

export class StressGuard {
  constructor(options = {}) {
    const o = { ...STRESS_GUARD_DEFAULTS, ...(options || {}) };
    this.maxMessageBytes = o.maxMessageBytes;
    this.maxMessagesPerPeerPerSec = o.maxMessagesPerPeerPerSec;
    this.maxMessagesGlobalPerSec = o.maxMessagesGlobalPerSec;
    this.maxConnectionsPerIp = o.maxConnectionsPerIp;
    this.maxConnectionsGlobal = o.maxConnectionsGlobal;
    this.maxChurnPerIpPerSec = o.maxChurnPerIpPerSec;
    this.eclipseThreshold = o.eclipseThreshold;
    this.cooldownMs = o.cooldownMs;
    this.now = typeof options.now === "function" ? options.now : Date.now;
    this.peerMessages = new Map();
    this.globalMessages = [];
    this.globalHead = 0;
    this.connectionsByIp = new Map();
    this.globalConnections = 0;
    this.churnByIp = new Map();
    this.seenMessages = new Set();
    this.rejected = 0;
    this.accepted = 0;
    this.dropped = 0;
  }

  #windowStart() { return nowMs(this.now) - 1000; }

  #peerState(peerId) {
    if (!this.peerMessages.has(peerId)) this.peerMessages.set(peerId, { timestamps: [], head: 0, cooldownUntil: 0 });
    return this.peerMessages.get(peerId);
  }

  allowConnection(ip) {
    const ipStr = String(ip);
    const st = this.connectionsByIp.get(ipStr) ?? 0;
    if (st >= this.maxConnectionsPerIp) { this.rejected++; return { ok: false, code: "STRESS_CONN_PER_IP_LIMIT" }; }
    if (this.globalConnections >= this.maxConnectionsGlobal) { this.rejected++; return { ok: false, code: "STRESS_CONN_GLOBAL_LIMIT" }; }
    // churn
    const now = nowMs(this.now);
    const churn = this.churnByIp.get(ipStr) ?? { timestamps: [], head: 0 };
    const ws = now - 1000;
    while (churn.head < churn.timestamps.length && churn.timestamps[churn.head] <= ws) churn.head++;
    if (churn.timestamps.length - churn.head >= this.maxChurnPerIpPerSec) {
      this.rejected++; return { ok: false, code: "STRESS_CHURN_LIMIT" };
    }
    churn.timestamps.push(now);
    this.churnByIp.set(ipStr, churn);
    // eclipse: count distinct? if too many from same ip already
    if (st >= this.eclipseThreshold) { this.rejected++; return { ok: false, code: "STRESS_ECLIPSE_LIMIT" }; }
    this.connectionsByIp.set(ipStr, st + 1);
    this.globalConnections++;
    return { ok: true };
  }

  releaseConnection(ip) {
    const ipStr = String(ip);
    const st = this.connectionsByIp.get(ipStr) ?? 0;
    if (st > 0) this.connectionsByIp.set(ipStr, st - 1);
    if (this.globalConnections > 0) this.globalConnections--;
  }

  allowMessage(peerId, size, messageId = null) {
    if (typeof size !== "number" || size < 0 || size > this.maxMessageBytes) {
      this.rejected++; this.dropped++;
      return { ok: false, code: "STRESS_MESSAGE_TOO_LARGE" };
    }
    if (messageId !== null && this.seenMessages.has(messageId)) {
      this.rejected++;
      return { ok: false, code: "STRESS_REPLAY" };
    }
    const now = nowMs(this.now);
    const st = this.#peerState(peerId);
    if (now < st.cooldownUntil) { this.rejected++; return { ok: false, code: "STRESS_PEER_COOLDOWN" }; }
    const ws = now - 1000;
    while (st.head < st.timestamps.length && st.timestamps[st.head] <= ws) st.head++;
    if (st.timestamps.length - st.head >= this.maxMessagesPerPeerPerSec) {
      st.cooldownUntil = now + this.cooldownMs;
      this.rejected++;
      return { ok: false, code: "STRESS_PEER_RATE_LIMIT" };
    }
    // global
    while (this.globalHead < this.globalMessages.length && this.globalMessages[this.globalHead] <= ws) this.globalHead++;
    if (this.globalMessages.length - this.globalHead >= this.maxMessagesGlobalPerSec) {
      this.rejected++;
      return { ok: false, code: "STRESS_GLOBAL_RATE_LIMIT" };
    }
    st.timestamps.push(now);
    this.globalMessages.push(now);
    if (messageId !== null) this.seenMessages.add(messageId);
    this.accepted++;
    return { ok: true };
  }

  stats() {
    return { accepted: this.accepted, rejected: this.rejected, dropped: this.dropped, globalConnections: this.globalConnections };
  }
}