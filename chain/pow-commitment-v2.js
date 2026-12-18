// PoW header commitment, version 2: a candidate for a protocol upgrade, not an active rule.
//
// The v1 commitment in pow.js binds chain id, height, parent hash, Merkle root, timestamp, target
// and nonce. It does not bind evidenceRoot, stateRoot or the EVM transaction list, so work found
// for one set of those fields stays valid when they change. This module closes that gap with a
// versioned, domain separated commitment over every consensus-relevant block field, plus an
// explicit presence map so an absent optional field can never be swapped for a present one.
//
// Nothing here is reached from block validation. chain/core.js still imports pow.js, and
// POW_V2_ACTIVATION stays "inactive": validateWorkV2 refuses to run until a reviewed protocol
// upgrade activates it. Existing blocks and Genesis therefore keep their current rules.
import { createHash } from "node:crypto";
import { canonicalJson } from "./crypto.js";

export class PowCommitmentError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "PowCommitmentError";
    this.code = code;
  }
}

const fail = (code, message) => { throw new PowCommitmentError(code, message); };

export const POW_V2_DOMAIN = "snn-pow-v2";
export const POW_V2_VERSION = 2;
export const POW_V2_ACTIVATION = "inactive";

const TWO_256 = 1n << 256n;
const HASH = /^[0-9a-f]{64}$/;

// The exact field set. Anything missing, extra, inherited or accessor-backed is refused, so a
// header cannot smuggle a field past the commitment or hide one from it.
const REQUIRED = Object.freeze(["chainId", "height", "prevHash", "merkleRoot", "evidenceRoot", "timestamp", "target", "nonce"]);
const OPTIONAL = Object.freeze(["stateRoot", "evmTxsRoot"]);

function snapshot(block) {
  if (block === null || typeof block !== "object" || Array.isArray(block)) {
    fail("POW_V2_HEADER_INVALID", "PoW header must be a plain data object.");
  }
  let descriptors;
  try {
    descriptors = Object.getOwnPropertyDescriptors(block);
    if (Object.getPrototypeOf(block) !== Object.prototype && Object.getPrototypeOf(block) !== null) {
      fail("POW_V2_HEADER_INVALID", "PoW header prototype is not permitted.");
    }
  } catch (error) {
    if (error instanceof PowCommitmentError) throw error;
    fail("POW_V2_HEADER_INVALID", "PoW header cannot be inspected safely.");
  }
  const keys = Reflect.ownKeys(descriptors);
  for (const key of keys) {
    if (typeof key !== "string") fail("POW_V2_HEADER_INVALID", "PoW header must not carry symbol fields.");
    if (!REQUIRED.includes(key) && !OPTIONAL.includes(key)) {
      fail("POW_V2_HEADER_UNKNOWN_FIELD", "PoW header carries an unknown field.");
    }
    const descriptor = descriptors[key];
    if (!descriptor.enumerable || !Object.hasOwn(descriptor, "value")) {
      fail("POW_V2_HEADER_INVALID", "PoW header fields must be enumerable data properties.");
    }
  }
  for (const key of REQUIRED) {
    if (!Object.hasOwn(descriptors, key)) fail("POW_V2_HEADER_MISSING_FIELD", "PoW header is missing a required field.");
  }
  const out = Object.create(null);
  for (const key of [...REQUIRED, ...OPTIONAL]) {
    if (Object.hasOwn(descriptors, key)) out[key] = descriptors[key].value;
  }
  return out;
}

function checkShape(header) {
  if (typeof header.chainId !== "string" || header.chainId.length < 1 || header.chainId.length > 128) {
    fail("POW_V2_HEADER_INVALID", "Chain id is malformed.");
  }
  if (!Number.isSafeInteger(header.height) || header.height < 0) {
    fail("POW_V2_HEADER_INVALID", "Block height is malformed.");
  }
  for (const key of ["prevHash", "merkleRoot", "evidenceRoot"]) {
    if (typeof header[key] !== "string" || !HASH.test(header[key])) {
      fail("POW_V2_HEADER_INVALID", "PoW header hash field is malformed.");
    }
  }
  if (!Number.isSafeInteger(header.timestamp) || header.timestamp < 1) {
    fail("POW_V2_HEADER_INVALID", "Block timestamp is malformed.");
  }
  if (typeof header.target !== "bigint" || header.target < 1n || header.target >= TWO_256) {
    fail("POW_V2_HEADER_INVALID", "Target is outside the 256-bit range.");
  }
  if (!Number.isSafeInteger(header.nonce) || header.nonce < 0 || header.nonce >= 2 ** 53) {
    fail("POW_V2_HEADER_INVALID", "Nonce is malformed.");
  }
  for (const key of OPTIONAL) {
    if (header[key] !== undefined && (typeof header[key] !== "string" || !HASH.test(header[key]))) {
      fail("POW_V2_HEADER_INVALID", "Optional PoW header hash field is malformed.");
    }
  }
}

// Canonical commitment body. The presence map is part of the preimage, so the absence of stateRoot
// or evmTxsRoot is itself committed and cannot be turned into a present value later.
export function commitmentFieldsV2(block) {
  const header = snapshot(block);
  checkShape(header);
  return Object.freeze({
    domain: POW_V2_DOMAIN,
    version: POW_V2_VERSION,
    chainId: header.chainId,
    height: header.height,
    prevHash: header.prevHash,
    merkleRoot: header.merkleRoot,
    evidenceRoot: header.evidenceRoot,
    timestamp: header.timestamp,
    target: header.target.toString(16),
    stateRoot: header.stateRoot ?? null,
    evmTxsRoot: header.evmTxsRoot ?? null,
    present: Object.freeze({ stateRoot: header.stateRoot !== undefined, evmTxsRoot: header.evmTxsRoot !== undefined }),
    nonce: header.nonce,
  });
}

export function headerPreimageV2(block) {
  return Buffer.from(canonicalJson(commitmentFieldsV2(block)), "utf8");
}

export function workHashV2(block) {
  const first = createHash("sha256").update(headerPreimageV2(block)).digest();
  return BigInt("0x" + createHash("sha256").update(first).digest("hex"));
}

// Stable digest of the commitment itself, for a mining job to reference one exact candidate.
export function commitmentDigestV2(block) {
  return createHash("sha256").update(headerPreimageV2(block)).digest("hex");
}

export function assertPowV2ActivationAllowed() {
  if (POW_V2_ACTIVATION !== "active") {
    fail("POW_V2_NOT_ACTIVATED", "PoW commitment v2 is not activated by a reviewed protocol upgrade.");
  }
}

// The target always comes from the caller's chain rules, never from the header, and the header
// stating a different target is a hard rejection rather than a re-derivation.
export function validateWorkV2(block, expectedTarget, chainId) {
  assertPowV2ActivationAllowed();
  if (typeof expectedTarget !== "bigint" || expectedTarget < 1n || expectedTarget >= TWO_256) {
    fail("POW_V2_BAD_TARGET", "Expected target is outside the 256-bit range.");
  }
  const header = snapshot(block);
  checkShape(header);
  if (typeof chainId !== "string" || chainId.length < 1 || header.chainId !== chainId) {
    fail("POW_V2_WRONG_CHAIN", "Work belongs to another chain.");
  }
  if (header.target !== expectedTarget) {
    fail("POW_V2_BAD_TARGET", "Header target does not match the chain rules.");
  }
  const hash = workHashV2(header);
  if (hash > expectedTarget) fail("POW_V2_INVALID", "Work does not meet the target.");
  return hash;
}
