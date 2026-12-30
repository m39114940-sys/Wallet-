// Unified hashing with explicit domain separation.
//
// One canonical encoding + one entry point. A hash without a named context is
// not available: callers must choose a context from HASH_CONTEXTS.

import { createHash as nodeCreateHash } from "node:crypto";
export { createHash } from "node:crypto";

export const HASH_CONTEXTS = Object.freeze({
  TX: "tx",
  BLOCK: "block",
  ACCOUNT_STATE: "account-state",
  NETWORK_MESSAGE: "network-message",
  SIGNATURE_PROOF: "signature-proof",
  MERKLE_NODE: "merkle-node",
  MERKLE_ROOT: "merkle-root",
});

const ALLOWED_CONTEXTS = new Set(Object.values(HASH_CONTEXTS));

function canonicalize(value, seen = new Set()) {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("HASH_NON_FINITE_NUMBER");
    return "n:" + JSON.stringify(value);
  }
  if (typeof value === "string") return "s:" + JSON.stringify(value);
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
    return "b:" + Buffer.from(value).toString("hex");
  }
  if (Array.isArray(value)) {
    return "a:[" + value.map((v) => canonicalize(v, seen)).join(",") + "]";
  }
  if (typeof value === "object") {
    if (seen.has(value)) throw new Error("HASH_CYCLIC_VALUE");
    seen.add(value);
    const keys = Object.keys(value).sort();
    const body = keys.map((k) => JSON.stringify(k) + ":" + canonicalize(value[k], seen)).join(",");
    seen.delete(value);
    return "o:{" + body + "}";
  }
  throw new Error("HASH_UNSUPPORTED_VALUE");
}

export function canonicalEncode(value) {
  return canonicalize(value);
}

export function hashWithContext(context, data) {
  if (typeof context !== "string" || !ALLOWED_CONTEXTS.has(context)) {
    throw new Error("HASH_CONTEXT_REQUIRED");
  }
  const preimage = context + "\u0000" + canonicalEncode(data);
  return nodeCreateHash("sha256").update(preimage, "utf8").digest("hex");
}

// Convenience for tests; not a context-free hash.
export function sha256Hex(value) {
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
    return nodeCreateHash("sha256").update(value).digest("hex");
  }
  return nodeCreateHash("sha256").update(String(value), "utf8").digest("hex");
}

export function hashTx(data) { return hashWithContext(HASH_CONTEXTS.TX, data); }
export function hashBlock(data) { return hashWithContext(HASH_CONTEXTS.BLOCK, data); }
export function hashAccountState(data) { return hashWithContext(HASH_CONTEXTS.ACCOUNT_STATE, data); }
export function hashNetworkMessage(data) { return hashWithContext(HASH_CONTEXTS.NETWORK_MESSAGE, data); }
export function hashSignatureProof(data) { return hashWithContext(HASH_CONTEXTS.SIGNATURE_PROOF, data); }
export function hashMerkleNode(data) { return hashWithContext(HASH_CONTEXTS.MERKLE_NODE, data); }
export function hashMerkleRoot(data) { return hashWithContext(HASH_CONTEXTS.MERKLE_ROOT, data); }

export function merkleNode(left, right) {
  return hashMerkleNode({ left, right });
}

export function merkleRoot(leaves) {
  if (!Array.isArray(leaves) || leaves.length === 0) return hashMerkleRoot({ leaves: [] });
  let level = leaves.map((x) => (typeof x === "string" ? x : hashMerkleNode({ leaf: x })));
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i];
      const right = i + 1 < level.length ? level[i + 1] : left;
      next.push(merkleNode(left, right));
    }
    level = next;
  }
  return level[0];
}
