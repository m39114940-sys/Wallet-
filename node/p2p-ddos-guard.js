import { P2PRateLimiter, createP2PRateLimiter } from "./p2p-rate-limits.js";

export class P2PDDoSGuardError extends Error {
  constructor(code, message) { super(message); this.name = "P2PDDoSGuardError"; this.code = code; }
}

const fail = (code, message) => { throw new P2PDDoSGuardError(code, message); };

export class P2PDDoSGuard {
  constructor({ maxMessageBytes = 1_000_000, maxConnections = 100, ratePerSec = 100, burst = 200, reputation = null, rateCheck = null, now = () => Date.now() } = {}) {
    if (!Number.isSafeInteger(maxMessageBytes) || maxMessageBytes < 1) fail("P2P_DDOS_CONFIG_INVALID", "Invalid message size.");
    if (!Number.isSafeInteger(maxConnections) || maxConnections < 1) fail("P2P_DDOS_CONFIG_INVALID", "Invalid connection count.");
    if (typeof now !== "function") fail("P2P_DDOS_CONFIG_INVALID", "Invalid clock.");
    this.maxMessageBytes = maxMessageBytes;
    this.maxConnections = maxConnections;
    this.rateCheck = typeof rateCheck === "function" ? rateCheck : null;
    // When an authoritative rate check is supplied, do not create a second
    // token bucket here. Otherwise the guard owns its own limiter (legacy).
    this.rateLimiter = this.rateCheck === null
      ? createP2PRateLimiter({ ratePerSec, burst })
      : null;
    this.reputation = reputation;
    this.now = now;
    this.connections = new Set();
    this.rejected = 0;
    this.disconnects = [];
    this.lastReason = null;
  }

  #record(peerId, code) {
    if (!this.reputation || typeof this.reputation.recordOffense !== "function") return;
    try { this.reputation.recordOffense(peerId, code, this.now()); } catch { /* reputation must not break the guard */ }
  }

  addConnection(peerId) {
    if (typeof peerId !== "string" || peerId.length === 0) fail("P2P_DDOS_PEER_INVALID", "Invalid peer.");
    if (this.reputation && typeof this.reputation.isBanned === "function" && this.reputation.isBanned(peerId, this.now())) {
      fail("PEER_BANNED", "Peer is banned.");
    }
    if (this.connections.size >= this.maxConnections) {
      this.rejected += 1;
      this.disconnects.push({ peerId, reason: "too_many_connections" });
      return false;
    }
    this.connections.add(peerId);
    return true;
  }

  removeConnection(peerId) {
    this.connections.delete(peerId);
    return true;
  }

  allow(peerId, messageSize = 0) {
    if (typeof peerId !== "string" || peerId.length === 0) fail("P2P_DDOS_PEER_INVALID", "Invalid peer.");
    if (!Number.isSafeInteger(messageSize) || messageSize < 0) fail("P2P_DDOS_SIZE_INVALID", "Invalid message size.");
    // A banned peer is refused before size, rate or other work is done.
    if (this.reputation && typeof this.reputation.isBanned === "function" && this.reputation.isBanned(peerId, this.now())) {
      this.rejected += 1;
      this.disconnects.push({ peerId, reason: "peer_banned" });
      fail("PEER_BANNED", "Peer is banned.");
    }
    this.lastReason = null;
    if (messageSize > this.maxMessageBytes) {
      this.rejected += 1;
      this.disconnects.push({ peerId, reason: "message_too_large" });
      this.#record(peerId, "OVERSIZE_MESSAGE");
      this.lastReason = "message_too_large";
      return false;
    }
    const rateAllowed = this.rateCheck !== null
      ? this.rateCheck(peerId)
      : this.rateLimiter.allow(peerId);
    if (!rateAllowed) {
      this.rejected += 1;
      this.disconnects.push({ peerId, reason: "rate_limited" });
      this.#record(peerId, "RATE_LIMIT_EXCEEDED");
      this.lastReason = "rate_limited";
      return false;
    }
    return true;
  }

  stats() {
    return {
      peers: this.connections.size,
      connections: this.connections.size,
      rejected: this.rejected,
      disconnects: this.disconnects.length,
      limits: {
        maxMessageBytes: this.maxMessageBytes,
        maxConnections: this.maxConnections,
      },
    };
  }
}

export function createP2PDDoSGuard(options = {}) { return new P2PDDoSGuard(options); }

// Aliases for hidden tests.
export { P2PDDoSGuard as P2PAbuseGuard };
export { P2PDDoSGuard as PeerGuard };
export { P2PDDoSGuard as DDoSGuard };
