// Peer book: keeps learned addresses apart from trusted peers.
//
// Rules (see docs/peer-discovery.md):
// - Addresses learned over the network are CANDIDATES. They are never dialed for consensus,
//   broadcast to, or synced from until admitted.
// - A candidate is ADMITTED only when its node identity is in the operator's trust list
//   (nodeId -> { publicKey, tlsFingerprint, url }). Admission happens after a successful challenge-response.
// - Both sets are bounded. A full candidate set drops new addresses instead of evicting old ones,
//   so an attacker cannot flush honest entries by flooding.
// - Addresses must be https URLs of reasonable length. Anything else is rejected.

import { PEER_SOURCE_LIMIT_DEFAULTS, peerSourceKeyForUrl } from "./p2p-source-diversity.js";

const MAX_URL_LENGTH = 200;
const REJECT_MS = 10 * 60 * 1000; // a rejected address is ignored for this long, even if gossip repeats it
const MAX_REJECTED = 1024;
const PEER_LIST_SOURCE = Symbol("peerListSource");

// Attach the authenticated request URL to a /peers response array. The transport calls this,
// and the tag survives the bounded slice() that the node applies before peerBook.learn().
// The tag cannot be supplied by peer JSON, so a peer cannot claim another source.
export function withPeerListSource(peers, source) {
  Object.defineProperty(peers, PEER_LIST_SOURCE, { value: source, enumerable: false });
  Object.defineProperty(peers, "slice", {
    enumerable: false,
    value(start, end) {
      return withPeerListSource(Array.prototype.slice.call(this, start, end), source);
    },
  });
  return peers;
}

export function peerListSourceOf(peers) {
  return Array.isArray(peers) ? peers[PEER_LIST_SOURCE] ?? null : null;
}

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
  return `https://${parsed.host}${parsed.pathname.replace(/\/+$/, "")}`;
}

export class PeerBook {
  // trusted: Map nodeId -> operator trust record (or a legacy public-key string for isolated callers).
  constructor({
    trusted = new Map(), maxCandidates = 64, maxCandidatesPerSource = PEER_SOURCE_LIMIT_DEFAULTS.maxCandidatesPerSource,
    maxCandidatesPerSubnet = PEER_SOURCE_LIMIT_DEFAULTS.maxCandidatesPerSubnet,
    maxActive = 16, maxActivePerSource = PEER_SOURCE_LIMIT_DEFAULTS.maxActivePeersPerSource,
    selfUrl = null, now = () => Date.now(),
  } = {}) {
    if (!Number.isSafeInteger(maxCandidates) || maxCandidates < 0 ||
        !Number.isSafeInteger(maxCandidatesPerSource) || maxCandidatesPerSource < 0 ||
        !Number.isSafeInteger(maxCandidatesPerSubnet) || maxCandidatesPerSubnet < 0 ||
        !Number.isSafeInteger(maxActive) || maxActive < 0 ||
        !Number.isSafeInteger(maxActivePerSource) || maxActivePerSource < 0 ||
        typeof now !== "function") {
      throw new TypeError("peer limits must be non-negative safe integers and now must be a function");
    }
    this.now = now;
    this.rejected = new Map(); // url -> time until which it is ignored
    this.trusted = new Map(trusted);
    this.maxCandidates = maxCandidates;
    this.maxCandidatesPerSource = maxCandidatesPerSource;
    this.maxCandidatesPerSubnet = maxCandidatesPerSubnet;
    this.maxActive = maxActive;
    this.maxActivePerSource = maxActivePerSource;
    this.selfUrl = selfUrl ? normalizeUrl(selfUrl) : null;
    this.candidates = new Set();
    this.candidateSources = new Map(); // candidate url -> gossip source url (or null)
    this.sourceCandidateCounts = new Map(); // source url (or null) -> candidate count
    this.candidateSubnets = new Map(); // candidate url -> network/subnet source key
    this.subnetCandidateCounts = new Map(); // network/subnet source key -> candidate count
    this.active = new Map(); // url -> nodeId
    this.activePeerSources = new Map(); // active url -> source keys that count this peer
    this.activeSourceCounts = new Map(); // source key -> active peer count
  }

  removeCandidate(url) {
    if (!this.candidateSources.has(url)) return;
    const source = this.candidateSources.get(url);
    const subnet = this.candidateSubnets.get(url);
    this.candidates.delete(url);
    this.candidateSources.delete(url);
    this.candidateSubnets.delete(url);
    const count = this.sourceCandidateCounts.get(source) ?? 0;
    if (count <= 1) this.sourceCandidateCounts.delete(source);
    else this.sourceCandidateCounts.set(source, count - 1);
    if (subnet !== undefined) {
      const subnetCount = this.subnetCandidateCounts.get(subnet) ?? 0;
      if (subnetCount <= 1) this.subnetCandidateCounts.delete(subnet);
      else this.subnetCandidateCounts.set(subnet, subnetCount - 1);
    }
  }

  #removeActiveSourceKeys(url) {
    const keys = this.activePeerSources.get(url);
    if (!keys) return;
    this.activePeerSources.delete(url);
    for (const key of keys) {
      const count = this.activeSourceCounts.get(key) ?? 0;
      if (count <= 1) this.activeSourceCounts.delete(key);
      else this.activeSourceCounts.set(key, count - 1);
    }
  }

  // The node's own address, set whenever it is known, so gossip never adds us to our own candidates.
  setSelf(url) {
    const previous = this.selfUrl;
    this.selfUrl = url ? normalizeUrl(url) : null;
    if (previous) this.removeCandidate(previous);
    if (this.selfUrl) this.removeCandidate(this.selfUrl);
  }

  // Gossip entry point. Returns how many new candidates were stored.
  // source is the authenticated active peer that supplied this list. Each source has its own quota,
  // so one peer cannot fill the global candidate pool and block honest peers.
  learn(urls, source = null) {
    if (!Array.isArray(urls)) throw new PeerBookError("BAD_LIST", "peer list must be an array");
    if (source === null) source = peerListSourceOf(urls);
    let sourceKey = null;
    if (source !== null) {
      try {
        sourceKey = normalizeUrl(source);
      } catch {
        throw new PeerBookError("BAD_SOURCE", "gossip source must be a valid https URL");
      }
    }
    let added = 0;
    for (const raw of urls.slice(0, 100)) {
      let url;
      try {
        url = normalizeUrl(raw);
      } catch {
        continue; // invalid entries are skipped, not fatal
      }
      if (url === this.selfUrl || this.active.has(url) || this.candidates.has(url)) continue;
      if ((this.rejected.get(url) ?? 0) > this.now()) continue;
      if (this.candidates.size >= this.maxCandidates) break;
      const sourceCount = this.sourceCandidateCounts.get(sourceKey) ?? 0;
      if (sourceCount >= this.maxCandidatesPerSource) continue;
      const subnetKey = peerSourceKeyForUrl(url);
      const subnetCount = this.subnetCandidateCounts.get(subnetKey) ?? 0;
      if (subnetCount >= this.maxCandidatesPerSubnet) continue;
      this.candidates.add(url);
      this.candidateSources.set(url, sourceKey);
      this.candidateSubnets.set(url, subnetKey);
      this.sourceCandidateCounts.set(sourceKey, sourceCount + 1);
      this.subnetCandidateCounts.set(subnetKey, subnetCount + 1);
      added += 1;
    }
    return added;
  }

  // Called by the caller after the challenge-response succeeded for this url.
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
    const alreadyActive = this.active.get(key) === nodeId;
    if (!alreadyActive && this.active.size >= this.maxActive) {
      throw new PeerBookError("FULL", "active peer set is full");
    }
    const learnedSource = this.candidateSources.get(key) ?? null;
    const sourceKeys = new Set([peerSourceKeyForUrl(key)]);
    if (learnedSource !== null) sourceKeys.add(`gossip:${learnedSource}`);
    if (!alreadyActive) {
      for (const sourceKey of sourceKeys) {
        if ((this.activeSourceCounts.get(sourceKey) ?? 0) >= this.maxActivePerSource) {
          throw new PeerBookError("P2P_SOURCE_ACTIVE_LIMIT", "active peer limit for this source is full");
        }
      }
    }
    this.removeCandidate(key);
    if (!alreadyActive) {
      this.activePeerSources.set(key, sourceKeys);
      for (const sourceKey of sourceKeys) {
        this.activeSourceCounts.set(sourceKey, (this.activeSourceCounts.get(sourceKey) ?? 0) + 1);
      }
    }
    this.active.set(key, nodeId);
    return key;
  }

  normalize(url) {
    return normalizeUrl(url);
  }

  drop(url) {
    const key = normalizeUrl(url);
    this.#removeActiveSourceKeys(key);
    this.active.delete(key);
  }

  isActive(url) {
    return this.active.has(normalizeUrl(url));
  }

  activeUrls() {
    return [...this.active.keys()];
  }

  // A candidate that failed to connect, or was not trusted, is removed. Gossip can supply it again later.
  reject(url) {
    const key = normalizeUrl(url);
    this.removeCandidate(key);
    if (this.rejected.size >= MAX_REJECTED) this.rejected.delete(this.rejected.keys().next().value);
    this.rejected.set(key, this.now() + REJECT_MS);
  }

  candidateUrls() {
    return [...this.candidates];
  }
}
