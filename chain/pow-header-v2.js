// Proof of Work header commitment, version 2. Isolated: nothing in production imports this module yet.
//
// Version 1 (chain/pow.js) commits to chain id, height, parent hash, Merkle root, timestamp, target and
// nonce. It does not commit to the block's evidence root, EVM transaction root, or state root, so work
// could stay valid after those parts of the block changed.
//
// Version 2 commits to every block field that consensus depends on. Each root is passed in already
// computed, so this module stays pure and does not depend on block construction.
//
// Rules:
// - Domain-separated from v1 ("snn-pow-v2"), so a v1 proof is never valid as a v2 proof.
// - Canonical JSON with a fixed field set. A missing or unknown field is rejected, never ignored.
// - stateRoot must be present: a 64-hex root, or null for chains that do not carry one.
// - Activation is a protocol upgrade decision. Until then, no block is built or accepted with v2.

import { createHash } from "node:crypto";
import { canonicalJson } from "./crypto.js";
import { PowError } from "./pow.js";

export const HEADER_V2_DOMAIN = "snn-pow-v2";

// The exact field set. Order here is documentation only; the encoding is canonical JSON.
export const HEADER_V2_FIELDS = Object.freeze([
  "chainId",
  "height",
  "parentHash",
  "txRoot",
  "evidenceRoot",
  "evmTxsRoot",
  "stateRoot",
  "timestamp",
  "target",
  "nonce",
]);

const HEX_64 = /^[0-9a-f]{64}$/;
const TWO_256 = 1n << 256n;

function requireHex64(value, name) {
  if (typeof value !== "string" || !HEX_64.test(value)) {
    throw new PowError("POW_V2_BAD_FIELD", `${name} يجب أن يكون 64 رقماً سداسياً عشرياً بحروف صغيرة.`);
  }
}

function requireSafeUint(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new PowError("POW_V2_BAD_FIELD", `${name} يجب أن يكون عدداً صحيحاً غير سالب.`);
  }
}

// Checks the header's shape and values. Returns the target as a bigint.
export function checkHeaderV2(header) {
  if (header === null || typeof header !== "object" || Array.isArray(header)) {
    throw new PowError("POW_V2_BAD_FIELD", "ترويسة الإثبات يجب أن تكون كائناً.");
  }
  const keys = Object.keys(header);
  for (const key of HEADER_V2_FIELDS) {
    if (!keys.includes(key)) throw new PowError("POW_V2_MISSING_FIELD", `حقل مفقود في ترويسة الإثبات: ${key}`);
  }
  for (const key of keys) {
    if (!HEADER_V2_FIELDS.includes(key)) throw new PowError("POW_V2_UNKNOWN_FIELD", `حقل غير معروف في ترويسة الإثبات: ${key}`);
  }
  if (typeof header.chainId !== "string" || header.chainId.length === 0) {
    throw new PowError("POW_V2_BAD_FIELD", "معرّف السلسلة غير صالح.");
  }
  requireSafeUint(header.height, "height");
  requireSafeUint(header.timestamp, "timestamp");
  requireSafeUint(header.nonce, "nonce");
  if (header.nonce >= 2 ** 53) throw new PowError("POW_V2_BAD_FIELD", "nonce خارج النطاق.");
  requireHex64(header.parentHash, "parentHash");
  requireHex64(header.txRoot, "txRoot");
  requireHex64(header.evidenceRoot, "evidenceRoot");
  requireHex64(header.evmTxsRoot, "evmTxsRoot");
  if (header.stateRoot !== null) requireHex64(header.stateRoot, "stateRoot");
  if (typeof header.target !== "bigint" || header.target < 1n || header.target >= TWO_256) {
    throw new PowError("POW_V2_BAD_FIELD", "الهدف يجب أن يكون عدداً بين 1 و 2^256 - 1.");
  }
  return header.target;
}

// The exact bytes hashed. target is hex so its encoding is fixed; stateRoot is null when absent.
export function headerPreimageV2(header) {
  checkHeaderV2(header);
  return Buffer.from(
    canonicalJson({
      domain: HEADER_V2_DOMAIN,
      chainId: header.chainId,
      height: header.height,
      parentHash: header.parentHash,
      txRoot: header.txRoot,
      evidenceRoot: header.evidenceRoot,
      evmTxsRoot: header.evmTxsRoot,
      stateRoot: header.stateRoot,
      timestamp: header.timestamp,
      target: header.target.toString(16),
      nonce: header.nonce,
    }),
    "utf8",
  );
}

// Double SHA-256 of the preimage, read as a big-endian integer, as in version 1.
export function workHashV2(header) {
  const first = createHash("sha256").update(headerPreimageV2(header)).digest();
  return BigInt("0x" + createHash("sha256").update(first).digest("hex"));
}

// Job id for external miners. Commits to every consensus field except the nonce, under a
// separate domain so a job id can never be replayed as a work preimage. Changing evidence,
// EVM txs or state root changes the job id. Searching for a nonce does not.
// Not used by the node. A future job protocol should accept only jobId + nonce and rebuild
// the header locally.
export const JOB_V2_DOMAIN = "snn-pow-v2-job";

export function jobCommitmentV2(header) {
  checkHeaderV2(header);
  const encoded = canonicalJson({
    domain: JOB_V2_DOMAIN,
    chainId: header.chainId,
    height: header.height,
    parentHash: header.parentHash,
    txRoot: header.txRoot,
    evidenceRoot: header.evidenceRoot,
    evmTxsRoot: header.evmTxsRoot,
    stateRoot: header.stateRoot,
    timestamp: header.timestamp,
    target: header.target.toString(16),
  });
  return createHash("sha256").update(encoded).digest("hex");
}

// Same error codes as version 1 for wrong chain, wrong target and invalid work.
// expectedTarget must be the target derived by the chain rules from history. The miner does
// not choose it: a header that states any other target is rejected before the hash is trusted.
export function validateWorkV2(header, expectedTarget, chainId) {
  const target = checkHeaderV2(header);
  if (header.chainId !== chainId) throw new PowError("POW_WRONG_CHAIN", "إثبات العمل ينتمي إلى سلسلة أخرى.");
  if (target !== expectedTarget) throw new PowError("POW_BAD_TARGET", "الهدف في الترويسة لا يطابق قاعدة الشبكة.");
  const hash = workHashV2(header);
  if (hash > expectedTarget) throw new PowError("POW_INVALID", "إثبات العمل لا يستوفي الهدف.");
  return hash;
}
