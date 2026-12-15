// Peer book: keeps learned addresses apart from trusted peers.
//
// Rules (see docs/peer-discovery.md):
// - Addresses learned over the network are CANDIDATES. They are never dialed for consensus,
//   broadcast to, or synced from until admitted.
// - A candidate is ADMITTED only when its node identity is in the operator's trust list
//   (nodeId -> { publicKey, tlsFingerprint, url }). Admission happens after a successful challenge-response.
// - Both sets are bounded. A full candidate set drops new addresses instead of evicting old ones.
// - Each authenticated gossip source has a separate candidate budget, preventing one peer
//   from monopolizing the entire candidate pool.
// - Addresses must be https URLs of reasonable length. Anything else is rejected.

const MAX_URL_LENGTH = 200;
const REJECT_MS = 10 * 60 * 1000;
const MAX_REJECTED = 1024;

export class PeerBookError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.name = "PeerBookError";
    this.code = code;
  }
}

export function normalizeUrl(url) {
  if (typeof url !== "string" || url.length === 0 || url.length > MAX_URL_LENGTH) {
    throw new PeerBookError("BAD_URL", "address must be a string of up to 200 characters");
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new PeerBookError("BAD_URL", "address is not a valid URL");
  }
  if (parsed.protocol !== "https:") throw new PeerBookError("BAD_URL", "address must use https");
  if (parsed.username || parsed.password) throw new PeerBookError("BAD_URL", "address must not contain credentials");
  if (parsed.search || parsed.hash) throw new PeerBookError("BAD_URL", "address must not contain a query or fragment");
  return `https://${parsed.host}${parsed.pathname.replace(/\\/+$/, "")}`;
}

export class PeerBook {
  constructor({ trusted = new Map(), maxCandidates = 64, maxCandidatesPerSource = 8, maxActive = 16, selfUrl = null, now = () => Date.now() } = {}) {
    if (!Number.isSafeInteger(maxCandidates) || maxCandidates < 1 ||
        !Number.isSafeInteger(maxCandidatesPerSource) || maxCandidatesPerSource < 1 ||
        !Number.isSafeInteger(maxActive) || maxActive < 1) {
      throw new TypeError("peer book capacities must be positive safe integers");
    }
    this.now = now;
    this.rejected = new Map();
    this.trusted = new Map(trusted);
    this.maxCandidates = maxCandidates;
    this.maxCandidatesPerSource = maxCandidatesPerSource;
    this.candidateSources = new Map();
    this.maxActive = maxActive;
    this.selfUrl = selfUrl ? normalizeUrl(selfUrl) : null;
    this.candidates = new Set();
    this.active = new Map();
  }

  setSelf(url) {
    this.selfUrl = url ? normalizeUrl(url) : null;
    if (this.selfUrl) {
      this.candidates.delete(this.selfUrl);
      this.candidateSources.delete(this.selfUrl);
    }
  }

  // Gossip entry point. Per-source accounting uses the authenticated node ID supplied by the caller.
  learn(urls, { source = "unspecified" } = {}) {
    if (!Array.isArray(urls)) throw new PeerBookError("BAD_LIST", "peer list must be an array");
    if (typeof source !== "string" || source.length === 0 || source.length > 128) {
      throw new PeerBookError("BAD_SOURCE", "gossip source must be a bounded identity");
    }
    let added = 0;
    let sourceCount = 0;
    for (const candidateSource of this.candidateSources.values()) {
      if (candidateSource === source) sourceCount += 1;
    }
    for (const raw of urls.slice(0, 100)) {
      let url;
      try {
        url = normalizeUrl(raw);
      } catch {
        continue;
      }
      if (url === this.selfUrl || this.active.has(url) || this.candidates.has(url)) continue;
      if ((this.rejected.get(url) ?? 0) > this.now()) continue;
      if (this.candidates.size >= this.maxCandidates) break;
      if (sourceCount >= this.maxCandidatesPerSource) continue;
      this.candidates.add(url);
      this.candidateSources.set(url, source);
      sourceCount += 1;
      added += 1;
    }
    return added;
  }

  admit(url, nodeId) {
    const key = normalizeUrl(url);
    if (!this.trusted.has(nodeId)) throw new PeerBookError("UNTRUSTED_NODE", "node identity is not in the trust list");
    const activeUrlForNode = [...this.active].find(([, activeNodeId]) => activeNodeId === nodeId)?.[0];
    if (activeUrlForNode !== undefined && activeUrlForNode !== key) {
      throw new PeerBookError("DUPLICATE_NODE", "node identity is already active at another address");
    }
    const activeNodeAtUrl = this.active.get(key);
    if (activeNodeAtUrl !== undefined && activeNodeAtUrl !== nodeId) {
      throw new PeerBookError("DUPLICATE_URL", "address is already bound to another active node identity");
    }
    if (!this.active.has(key) && this.active.size >= this.maxActive) {
      throw new PeerBookError("FULL", "active peer set is full");
    }
    this.candidates.delete(key);
    this.candidateSources.delete(key);
    this.active.set(key, nodeId);
    return key;
  }

  normalize(url) {
    return normalizeUrl(url);
  }

  drop(url) {
    this.active.delete(normalizeUrl(url));
  }

  isActive(url) {
    return this.active.has(normalizeUrl(url));
  }

  activeUrls() {
    return [...this.active.keys()];
  }

  reject(url) {
    const key = normalizeUrl(url);
    this.candidates.delete(key);
    this.candidateSources.delete(key);
    if (this.rejected.size >= MAX_REJECTED) this.rejected.delete(this.rejected.keys().next().value);
    this.rejected.set(key, this.now() + REJECT_MS);
  }

  candidateUrls() {
    return [...this.candidates];
  }
}
