// Peer source diversity: bounded grouping by network subnet, gossip source
// metadata and hostname. The limits reduce how much of a peer set one source
// can occupy. They do not prove unique identities or remove Sybil risk.

import { isIP } from "node:net";

export const PEER_SOURCE_LIMIT_DEFAULTS = Object.freeze({
  maxInboundPeersPerSource: 8,
  maxActivePeersPerSource: 8,
  maxCandidatesPerSource: 8,
  maxCandidatesPerSubnet: 8,
  maxOutboundTargetsPerSource: 4,
});

export const PEER_SOURCE_LIMIT_BOUNDS = Object.freeze({
  maxInboundPeersPerSource: 1_000,
  maxActivePeersPerSource: 1_000,
  maxCandidatesPerSource: 1_000,
  maxCandidatesPerSubnet: 1_000,
  maxOutboundTargetsPerSource: 1_000,
});

export class PeerSourceDiversityError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.name = "PeerSourceDiversityError";
    this.code = code;
  }
}

function invalid(message) {
  throw new PeerSourceDiversityError("P2P_SOURCE_CONFIG_INVALID", message);
}

export function normalizePeerSourceLimits(input = {}) {
  if (input === null || input === undefined) input = {};
  if (typeof input !== "object" || Array.isArray(input)) invalid("P2P source diversity limits must be a JSON object.");
  const proto = Object.getPrototypeOf(input);
  if (proto !== Object.prototype && proto !== null) invalid("P2P source diversity limits must be a plain object.");
  const result = { ...PEER_SOURCE_LIMIT_DEFAULTS };
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key !== "string" || !Object.hasOwn(PEER_SOURCE_LIMIT_DEFAULTS, key)) {
      invalid(`Unknown P2P source diversity limit: ${String(key)}`);
    }
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (!descriptor || !Object.hasOwn(descriptor, "value") || !descriptor.enumerable) {
      invalid(`P2P source diversity limit ${key} must be a plain data property.`);
    }
    const value = descriptor.value;
    const maximum = PEER_SOURCE_LIMIT_BOUNDS[key];
    if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
      invalid(`P2P source diversity limit ${key} must be an integer between 1 and ${maximum}.`);
    }
    result[key] = value;
  }
  return Object.freeze(result);
}

function ipv4Subnet(host) {
  const parts = host.split(".");
  return `ipv4:${parts[0]}.${parts[1]}.${parts[2]}.0/24`;
}

function ipv6Subnet(host) {
  // Group IPv6 addresses by their first three hextets (/48). This is a bounded
  // source bucket, not a full compressed-form normalizer.
  const [head, tail] = host.includes("::") ? host.split("::") : [host, ""];
  const headParts = head ? head.split(":") : [];
  const tailParts = tail ? tail.split(":") : [];
  const expanded = host.includes("::")
    ? [...headParts, ...Array(Math.max(0, 8 - headParts.length - tailParts.length)).fill("0"), ...tailParts]
    : headParts;
  return `ipv6:${expanded.slice(0, 3).join(":")}`;
}

function hostSourceKey(host) {
  const clean = host.toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
  if (clean.length === 0) return "address:unknown";
  const family = isIP(clean);
  if (family === 4) return ipv4Subnet(clean);
  if (family === 6) return ipv6Subnet(clean);
  return `host:${clean}`;
}

export function peerSourceKeyForAddress(address) {
  if (typeof address !== "string" || address.length === 0) return "address:unknown";
  return hostSourceKey(address.trim());
}

export function peerSourceKeyForUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return "url:invalid";
  }
  return hostSourceKey(parsed.hostname);
}

// Pick targets round-robin across source groups, capped per group. The input
// order inside each group is kept. A flood from one source cannot fill the
// outbound target list or starve targets from other sources.
export function selectDiverseTargets(targets, {
  maxPerSource = PEER_SOURCE_LIMIT_DEFAULTS.maxOutboundTargetsPerSource,
  sourceOf = peerSourceKeyForUrl,
} = {}) {
  if (!Number.isSafeInteger(maxPerSource) || maxPerSource < 1) {
    invalid("maxPerSource must be a positive safe integer.");
  }
  if (targets === null || targets === undefined || typeof targets[Symbol.iterator] !== "function") {
    invalid("targets must be iterable.");
  }
  if (typeof sourceOf !== "function") invalid("sourceOf must be a function.");
  const queues = new Map();
  for (const target of targets) {
    const key = sourceOf(target);
    if (!queues.has(key)) queues.set(key, []);
    const queue = queues.get(key);
    if (queue.length < maxPerSource) queue.push(target);
  }
  const result = [];
  let added = true;
  while (added) {
    added = false;
    for (const queue of queues.values()) {
      if (queue.length > 0) {
        result.push(queue.shift());
        added = true;
      }
    }
  }
  return result;
}
