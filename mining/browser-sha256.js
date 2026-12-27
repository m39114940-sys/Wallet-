// Shared SHA-256 proof-of-work helper used by the browser mining demo and Node tests.
//
// This module re-implements the exact header preimage and double SHA-256 used by
// chain/pow.js (domain "snn-pow-v1") so a hash produced in the browser can be
// checked against a node with byte-for-byte equality. It is dependency-light:
// only node:crypto and chain/crypto.js canonicalJson, both available in Node and
// (for canonicalJson) easy to port to a browser.
import { createHash } from "node:crypto";
import { canonicalJson } from "../chain/crypto.js";

const DOMAIN = "snn-pow-v1";

export function headerPreimage(header) {
  return Buffer.from(
    canonicalJson({
      domain: DOMAIN,
      chainId: header.chainId,
      height: header.height,
      parentHash: header.parentHash,
      merkleRoot: header.merkleRoot,
      timestamp: header.timestamp,
      target: (typeof header.target === "bigint" ? header.target : BigInt(header.target)).toString(16),
      nonce: header.nonce,
    }),
    "utf8",
  );
}

export function workHash(header) {
  const first = createHash("sha256").update(headerPreimage(header)).digest();
  return BigInt("0x" + createHash("sha256").update(first).digest("hex"));
}

export function meetsTarget(hash, target) {
  const t = typeof target === "bigint" ? target : BigInt(target);
  return hash <= t;
}
