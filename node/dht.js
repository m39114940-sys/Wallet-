// Kademlia-style DHT over an in-memory transport.
const K = 20;
const ALPHA = 3;
const PEER_TTL_MS = 60_000;

function xorDistance(a, b) {
  let d = 0n;
  const len = Math.max(a.length, b.length);
  const aa = a.padStart(len, "0");
  const bb = b.padStart(len, "0");
  for (let i = 0; i < len; i++) {
    const x = parseInt(aa[i], 16) ^ parseInt(bb[i], 16);
    d = (d << 4n) | BigInt(x);
  }
  return d;
}

function bucketIndex(selfId, otherId) {
  const d = xorDistance(selfId, otherId);
  if (d === 0n) return -1;
  return d.toString(2).length - 1;
}

export class DHT {
  constructor({ nodeId, transport, k = K, rateLimit = 10, maxSize = 1000 } = {}) {
    if (typeof nodeId !== "string" || nodeId.length === 0) throw new Error("bad nodeId");
    this.nodeId = nodeId;
    this.transport = transport;
    this.k = k;
    this.rateLimit = rateLimit;
    this.maxSize = maxSize;
    this.buckets = Array.from({ length: 256 }, () => []);
    this.peerStore = new Map();
    this.values = new Map();
    this.seenRequests = new Map();
    this.rateWindowStart = Date.now();
    this.rateWindowCount = 0;
    this.bootnodes = [];
  }

  _rateOk(peerId) {
    const now = Date.now();
    if (now - this.rateWindowStart > 1000) {
      this.seenRequests.clear();
      this.rateWindowCount = 0;
      this.rateWindowStart = now;
    }
    // Two limits: per peer (a single peer cannot flood) and global (many peers
    // cannot sum into a flood inside one window).
    if (this.rateWindowCount >= this.rateLimit) return false;
    const c = this.seenRequests.get(peerId) ?? 0;
    if (c >= this.rateLimit) return false;
    this.rateWindowCount += 1;
    this.seenRequests.set(peerId, c + 1);
    return true;
  }

  addPeer(peer) {
    if (!peer || typeof peer.id !== "string") return false;
    if (this.peerStore.size >= this.maxSize && !this.peerStore.has(peer.id)) return false;
    if (!this._rateOk(peer.id)) return false;
    const idx = bucketIndex(this.nodeId, peer.id);
    if (idx < 0) return false;
    const bucket = this.buckets[idx] ?? (this.buckets[idx] = []);
    if (bucket.find((p) => p.id === peer.id)) return true;
    if (bucket.length >= this.k) {
      const now = Date.now();
      const ei = bucket.findIndex((p) => (p.expiresAt ?? 0) < now);
      if (ei >= 0) bucket.splice(ei, 1);
      else return false;
    }
    bucket.push({ id: peer.id, addr: peer.addr, expiresAt: Date.now() + 60000, pinned: peer.pinned ?? true });
    this.peerStore.set(peer.id, { addr: peer.addr, expiresAt: Date.now() + 60000, pinned: peer.pinned ?? true });
    return true;
  }

  removePeer(id) {
    this.peerStore.delete(id);
    for (const b of this.buckets) {
      const i = b.findIndex((p) => p.id === id);
      if (i >= 0) b.splice(i, 1);
    }
  }

  expirePeers() {
    const now = Date.now();
    for (const [id, p] of this.peerStore) {
      if (p.expiresAt < now) this.removePeer(id);
    }
  }

  allPeers() { return [...this.peerStore.keys()]; }

  findNode(targetId, network) {
    const queried = new Set();
    let candidates = this.allPeers().map((id) => ({ id, dist: xorDistance(id, targetId) }));
    candidates.push({ id: this.nodeId, dist: xorDistance(this.nodeId, targetId) });
    candidates.sort((a, b) => (a.dist < b.dist ? -1 : 1));
    let changed = true;
    let steps = 0;
    const MAX_STEPS = 20;
    while (changed && steps < MAX_STEPS) {
      changed = false;
      steps++;
      const toQuery = candidates.filter((c) => !queried.has(c.id)).slice(0, 3);
      for (const c of toQuery) {
        queried.add(c.id);
        if (c.id === this.nodeId) continue;
        const peerDHT = network.get(c.id);
        if (!peerDHT) continue;
        const peerClosest = peerDHT.closestPeers(targetId, this.k);
        for (const pc of peerClosest) {
          if (!candidates.find((x) => x.id === pc)) {
            candidates.push({ id: pc, dist: xorDistance(pc, targetId) });
            changed = true;
          }
        }
      }
      candidates.sort((a, b) => (a.dist < b.dist ? -1 : 1));
      candidates = candidates.slice(0, this.k);
    }
    return candidates.slice(0, this.k).map((c) => c.id);
  }

  closestPeers(targetId, n) {
    const all = [this.nodeId, ...this.allPeers()];
    return all
      .map((id) => ({ id, dist: xorDistance(id, targetId) }))
      .sort((a, b) => (a.dist < b.dist ? -1 : 1))
      .slice(0, n)
      .map((x) => x.id);
  }

  store(key, value, network) {
    const targetId = key;
    const nodes = this.findNode(targetId, network);
    for (const nid of nodes) {
      const d = network.get(nid);
      if (d) d.values.set(key, value);
    }
    this.values.set(key, value);
    return nodes;
  }

  findValue(key, network) {
    if (this.values.has(key)) return this.values.get(key);
    const nodes = this.findNode(key, network);
    for (const nid of nodes) {
      const d = network.get(nid);
      if (d && d.values.has(key)) return d.values.get(key);
    }
    return null;
  }

  bootstrap(peers, network) {
    for (const p of peers) this.addPeer(p);
    this.findNode(this.nodeId, network);
  }

  rebootstrap(network) {
    if (this.allPeers().length === 0 && this.bootnodes.length > 0) {
      this.bootstrap(this.bootnodes.map((b) => ({ id: b, addr: b })), network);
    }
  }

  setBootnodes(nodes) { this.bootnodes = nodes; }

  pex() {
    return this.allPeers().map((id) => ({ id, addr: this.peerStore.get(id)?.addr }));
  }
}

export function createDHT(opts) { return new DHT(opts); }

export class DHTNetwork {
  constructor() { this.nodes = new Map(); }
  add(dht) { this.nodes.set(dht.nodeId, dht); }
  connect(aId, bId) {
    const a = this.nodes.get(aId);
    const b = this.nodes.get(bId);
    if (!a || !b) return false;
    return a.addPeer({ id: bId, addr: bId }) && b.addPeer({ id: aId, addr: aId });
  }
  allIds() { return [...this.nodes.keys()]; }
}
