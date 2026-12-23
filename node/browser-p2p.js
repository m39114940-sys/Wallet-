// Browser/phone P2P transport: content-addressed chunk exchange over a pluggable
// transport. The node side exposes an interface (requestChunk / serveChunk /
// handleIncoming) that both a browser (WebRTC data channel) and an HTTP server
// can implement. Signalling is expected to ride the existing node transport
// (WebSocket adapter or HTTP peer channel); this module only defines the
// chunk protocol on top of an already-connected transport.
//
// Transport contract (minimal):
//   transport.send(peerId, message) -> void | Promise
//   transport.onMessage(handler)    -> unsubscribe
//   transport.isConnected(peerId)   -> boolean
//   transport.connect(peerId)       -> Promise (optional)
//   transport.disconnect(peerId)    -> void (optional)
//
// Message envelope: { type, requestId, from, to, ... }.

import { randomUUID } from "node:crypto";

const CHUNK_REQUEST = "chunk-request";
const CHUNK_RESPONSE = "chunk-response";
const PIN_REQUEST = "pin-request";
const PIN_RESPONSE = "pin-response";

export class PeerNode {
  constructor({ id, transport, store, timeoutMs = 10000 }) {
    this.id = id;
    this.transport = transport;
    this.store = store;
    this.timeoutMs = timeoutMs;
    this.pending = new Map();
    this._unsub = null;
    this._started = false;
    this.stats = { requests: 0, served: 0, failures: 0, reconnects: 0 };
  }

  start() {
    if (this._started) return;
    this._started = true;
    this._unsub = this.transport.onMessage((msg) => this._onMessage(msg));
  }

  stop() {
    if (!this._started) return;
    this._started = false;
    if (this._unsub) this._unsub();
    this._unsub = null;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error("NODE_STOPPED"));
    }
    this.pending.clear();
  }

  async connect(peerId) {
    if (typeof this.transport.connect === "function") {
      await this.transport.connect(peerId);
    }
  }

  disconnect(peerId) {
    if (typeof this.transport.disconnect === "function") this.transport.disconnect(peerId);
  }

  isConnected(peerId) {
    return !!this.transport.isConnected(peerId);
  }

  async requestChunk(peerId, hash) {
    if (!this.isConnected(peerId)) throw new Error("PEER_NOT_CONNECTED");
    const requestId = randomUUID();
    const msg = { type: CHUNK_REQUEST, requestId, from: this.id, to: peerId, hash };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        this.stats.failures += 1;
        reject(new Error("REQUEST_TIMEOUT"));
      }, this.timeoutMs);
      this.pending.set(requestId, { resolve, reject, timer, hash });
      try { this.transport.send(peerId, msg); }
      catch (e) { clearTimeout(timer); this.pending.delete(requestId); reject(e); }
    });
  }

  _serveChunk(hash) {
    if (!this.store) return null;
    const buf = this.store._readChunkVerified ? this.store._readChunkVerified(hash, null) : null;
    if (buf) return buf;
    for (const m of (this.store.list ? this.store.list() : [])) {
      const man = this.store.getManifest(m.id);
      if (!man) continue;
      const c = man.chunks.find((x) => x.hash === hash);
      if (c) {
        const b = this.store._readChunkVerified(c.hash, c.size);
        if (b) return b;
      }
    }
    return null;
  }

  async _onMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.to && msg.to !== this.id) return;

    if (msg.type === CHUNK_REQUEST) {
      this.stats.requests += 1;
      const { requestId, from, hash } = msg;
      const data = this._serveChunk(hash);
      const reply = {
        type: CHUNK_RESPONSE,
        requestId,
        from: this.id,
        to: from,
        hash,
        ok: !!data,
        data: data ? data.toString("base64") : null,
        error: data ? null : "NOT_FOUND",
      };
      try { this.transport.send(from, reply); if (data) this.stats.served += 1; }
      catch { this.stats.failures += 1; }
      return;
    }

    if (msg.type === CHUNK_RESPONSE) {
      const p = this.pending.get(msg.requestId);
      if (!p) return;
      clearTimeout(p.timer);
      this.pending.delete(msg.requestId);
      if (!msg.ok || !msg.data) {
        this.stats.failures += 1;
        p.reject(new Error(msg.error || "CHUNK_NOT_FOUND"));
        return;
      }
      let buf;
      try { buf = Buffer.from(msg.data, "base64"); } catch { buf = null; }
      if (!buf) { this.stats.failures += 1; p.reject(new Error("BAD_ENCODING")); return; }
      const { createHash } = await import("node:crypto");
      const h = createHash("sha256").update(buf).digest("hex");
      if (h !== (msg.hash || p.hash)) {
        this.stats.failures += 1;
        p.reject(new Error("HASH_MISMATCH"));
        return;
      }
      p.resolve(buf);
      return;
    }
  }
}

export class InProcessTransport {
  constructor(options = {}) {
    this.peers = new Map();
    this.connections = new Set();
    this.dropRate = options.dropRate ?? 0;
    this.delayMs = options.delayMs ?? 0;
    this.failSend = options.failSend ?? null;
    this._rng = options.rng ?? Math.random;
  }

  register(peerId, handler) { this.peers.set(peerId, handler); }

  connect(a, b) {
    this.connections.add(`${a}->${b}`);
    this.connections.add(`${b}->${a}`);
  }
  disconnect(a, b) {
    this.connections.delete(`${a}->${b}`);
    this.connections.delete(`${b}->${a}`);
  }
  isConnected(peerId) {
    for (const c of this.connections) {
      if (c.startsWith(peerId + "->") || c.endsWith("->" + peerId)) return true;
    }
    return false;
  }

  onMessage(handler) {
    return () => {};
  }

  send(from, to, msg) {
    let actualFrom = from, actualTo = to, actualMsg = msg;
    if (msg === undefined) {
      throw new Error("send requires from and to");
    }
    const key = `${actualFrom}->${actualTo}`;
    const connected = this.connections.size === 0 || this.connections.has(key);
    if (!connected) throw new Error("NOT_CONNECTED");
    if (this.failSend && this.failSend(actualFrom, actualTo)) throw new Error("SEND_FAILED");
    if (this.dropRate > 0 && this._rng() < this.dropRate) return;
    const deliver = () => {
      const handler = this.peers.get(actualTo);
      if (handler) handler({ ...actualMsg, from: actualFrom, to: actualTo });
    };
    if (this.delayMs > 0) setTimeout(deliver, this.delayMs);
    else deliver();
  }
}

export function createTransportPair(options = {}) {
  const bus = new InProcessTransport(options);
  const makeTransportFor = (selfId, peerId) => ({
    _self: selfId,
    _peer: peerId,
    _bus: bus,
    send(peer, msg) { bus.send(selfId, peer, msg); },
    onMessage(handler) { bus.register(selfId, handler); return () => {}; },
    isConnected(peer) { return bus.isConnected(peer); },
    connect(peer) { bus.connect(selfId, peer); },
    disconnect(peer) { bus.disconnect(selfId, peer); },
  });
  return { bus, makeTransportFor };
}

export function withReconnect(fn, { attempts = 3, delayMs = 50 } = {}) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try { return await fn(); }
    catch (e) { lastErr = e; await new Promise((r) => setTimeout(r, delayMs)); }
  }
  throw lastErr;
}
