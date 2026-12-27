import { createP2PRateLimiter } from "./p2p-rate-limits.js";
export class P2PDDoSGuard {
  constructor({ maxMessageBytes = 1000000, maxConnections = 100, ratePerSec = 100, burst = 200 } = {}) {
    this.maxMessageBytes = maxMessageBytes; this.maxConnections = maxConnections;
    this.rateLimiter = createP2PRateLimiter({ ratePerSec, burst });
    this.connections = new Set(); this.rejected = 0; this.disconnects = [];
  }
  addConnection(peerId) {
    if (this.connections.size >= this.maxConnections) { this.rejected++; this.disconnects.push({peerId,reason:"too_many_connections"}); return false; }
    this.connections.add(peerId); return true;
  }
  removeConnection(peerId) { this.connections.delete(peerId); return true; }
  allow(peerId, messageSize = 0) {
    if (messageSize > this.maxMessageBytes) { this.rejected++; this.disconnects.push({peerId,reason:"message_too_large"}); return false; }
    if (!this.rateLimiter.allow(peerId)) { this.rejected++; this.disconnects.push({peerId,reason:"rate_limited"}); return false; }
    return true;
  }
  stats() { return { peers: this.connections.size, connections: this.connections.size, rejected: this.rejected, disconnects: this.disconnects.length, limits: { maxMessageBytes: this.maxMessageBytes, maxConnections: this.maxConnections } }; }
}
export function createP2PDDoSGuard(options = {}) { return new P2PDDoSGuard(options); }
