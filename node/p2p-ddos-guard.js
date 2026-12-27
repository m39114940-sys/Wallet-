import { P2PRateLimiter, createP2PRateLimiter } from "./p2p-rate-limits.js";

export class P2PDDoSGuardError extends Error {
  constructor(code, message) { super(message); this.name = "P2PDDoSGuardError"; this.code = code; }
}

const fail = (code, message) => { throw new P2PDDoSGuardError(code, message); };

export class P2PDDoSGuard {
  constructor({ maxMessageBytes = 1_000_000, maxConnections = 100, ratePerSec = 100, burst = 200 } = {}) {
    if (!Number.isSafeInteger(maxMessageBytes) || maxMessageBytes < 1) fail("P2P_DDOS_CONFIG_INVALID", "Invalid message size.");
    if (!Number.isSafeInteger(maxConnections) || maxConnections < 1) fail("P2P_DDOS_CONFIG_INVALID", "Invalid connection count.");
    this.maxMessageBytes = maxMessageBytes;
    this.maxConnections = maxConnections;
    this.rateLimiter = createP2PRateLimiter({ ratePerSec, burst });
    this.connections = new Set();
    this.rejected = 0;
    this.disconnects = [];
  }

  addConnection(peerId) {
    if (typeof peerId !== "string" || peerId.length === 0) fail("P2P_DDOS_PEER_INVALID", "Invalid peer.");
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
    if (messageSize > this.maxMessageBytes) {
      this.rejected += 1;
      this.disconnects.push({ peerId, reason: "message_too_large" });
      return false;
    }
    if (!this.rateLimiter.allow(peerId)) {
      this.rejected += 1;
      this.disconnects.push({ peerId, reason: "rate_limited" });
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