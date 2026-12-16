// Opt-in PoW v2 commitment primitive. Not wired into chain validation or mining jobs.
// Activation requires an explicit, reviewed protocol upgrade; V1 remains untouched.
import { createHash } from "node:crypto";
import { canonicalJson } from "./crypto.js";

const TWO_256 = 1n << 256n;
const MAX_ATTEMPTS = 10_000_000;
const HASH = /^[0-9a-f]{64}$/;
const HEADER_KEYS = Object.freeze([
  "powVersion", "headerSchemaVersion", "chainId", "height", "parentHash",
  "timestamp", "merkleRoot", "evidenceRoot", "evmCommitment", "stateRoot", "target",
]);

export class PowV2Error extends Error {
  constructor(code, message) {
    super(message);
    this.name = "PowV2Error";
    this.code = code;
  }
}

const fail = (code, message) => { throw new PowV2Error(code, message); };
const doubleSha256 = (bytes) => {
  const first = createHash("sha256").update(bytes).digest();
  return createHash("sha256").update(first).digest();
};

function snapshotHeader(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    fail("POW_V2_HEADER_INVALID", "PoW v2 header must be a plain object.");
  }
  let proto;
  let descriptors;
  try {
    proto = Object.getPrototypeOf(value);
    descriptors = Object.getOwnPropertyDescriptors(value);
  } catch {
    fail("POW_V2_HEADER_INVALID", "PoW v2 header cannot be inspected safely.");
  }
  if (proto !== Object.prototype && proto !== null) {
    fail("POW_V2_HEADER_INVALID", "PoW v2 header prototype is not permitted.");
  }
  const keys = Reflect.ownKeys(descriptors);
  if (keys.length !== HEADER_KEYS.length ||
      keys.some((key) => typeof key !== "string" || !HEADER_KEYS.includes(key))) {
    fail("POW_V2_HEADER_FIELDS", "PoW v2 header has missing or unexpected fields.");
  }
  const header = Object.create(null);
  for (const key of HEADER_KEYS) {
    const descriptor = descriptors[key];
    if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) {
      fail("POW_V2_HEADER_INVALID", "PoW v2 fields must be enumerable data properties.");
    }
    header[key] = descriptor.value;
  }
  return header;
}

function validateHeader(rawHeader) {
  const h = snapshotHeader(rawHeader);
  if (h.powVersion !== 2 || h.headerSchemaVersion !== 2 ||
      typeof h.chainId !== "string" || h.chainId.length < 1 || h.chainId.length > 128 ||
      !Number.isSafeInteger(h.height) || h.height < 1 ||
      !Number.isSafeInteger(h.timestamp) || h.timestamp < 1 ||
      typeof h.parentHash !== "string" || !HASH.test(h.parentHash) ||
      typeof h.merkleRoot !== "string" || !HASH.test(h.merkleRoot) ||
      typeof h.evidenceRoot !== "string" || !HASH.test(h.evidenceRoot) ||
      !(h.evmCommitment === null || (typeof h.evmCommitment === "string" && HASH.test(h.evmCommitment))) ||
      !(h.stateRoot === null || (typeof h.stateRoot === "string" && HASH.test(h.stateRoot))) ||
      typeof h.target !== "bigint" || h.target < 1n || h.target >= TWO_256) {
    fail("POW_V2_HEADER_INVALID", "PoW v2 header fields are malformed or non-canonical.");
  }
  return h;
}

// Every consensus-relevant candidate commitment is included. Null explicitly means absent.
export function powHeaderCommitmentV2(rawHeader) {
  const h = validateHeader(rawHeader);
  const envelope = {
    domain: "SNN-POW-HEADER-v2",
    powVersion: h.powVersion,
    headerSchemaVersion: h.headerSchemaVersion,
    chainId: h.chainId,
    height: h.height,
    parentHash: h.parentHash,
    timestamp: h.timestamp,
    merkleRoot: h.merkleRoot,
    evidenceRoot: h.evidenceRoot,
    evmCommitment: h.evmCommitment,
    stateRoot: h.stateRoot,
    target: h.target.toString(16),
  };
  return doubleSha256(Buffer.from(canonicalJson(envelope), "utf8")).toString("hex");
}

export function powWorkHashV2(rawHeader, nonce) {
  if (!Number.isSafeInteger(nonce) || nonce < 0) {
    fail("POW_V2_NONCE_INVALID", "PoW v2 nonce must be a non-negative safe integer.");
  }
  const commitment = powHeaderCommitmentV2(rawHeader);
  const preimage = Buffer.from(canonicalJson({
    domain: "SNN-POW-WORK-v2",
    headerCommitment: commitment,
    nonce,
  }), "utf8");
  return BigInt("0x" + doubleSha256(preimage).toString("hex"));
}

export function validateWorkV2(rawHeader, expectedTarget, chainId, nonce) {
  if (typeof expectedTarget !== "bigint" || expectedTarget < 1n || expectedTarget >= TWO_256) {
    fail("POW_V2_TARGET_INVALID", "Locally derived PoW v2 target is outside the 256-bit range.");
  }
  const header = validateHeader(rawHeader);
  if (header.chainId !== chainId) fail("POW_V2_WRONG_CHAIN", "PoW v2 proof belongs to another chain.");
  if (header.target !== expectedTarget) fail("POW_V2_TARGET_MISMATCH", "PoW v2 target differs from the locally derived target.");
  const hash = powWorkHashV2(header, nonce);
  if (hash > expectedTarget) fail("POW_V2_INVALID", "PoW v2 proof does not meet the locally derived target.");
  return hash;
}

export function mineV2(rawHeader, { startNonce = 0, maxAttempts = 1_000_000 } = {}) {
  const header = validateHeader(rawHeader);
  if (!Number.isSafeInteger(startNonce) || startNonce < 0 ||
      !Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > MAX_ATTEMPTS ||
      maxAttempts - 1 > Number.MAX_SAFE_INTEGER - startNonce) {
    fail("POW_V2_LIMIT_INVALID", "PoW v2 search bounds are invalid.");
  }
  for (let nonce = startNonce; nonce < startNonce + maxAttempts; nonce += 1) {
    if (powWorkHashV2(header, nonce) <= header.target) return Object.freeze({ header: Object.freeze({ ...header }), nonce });
  }
  fail("POW_V2_NOT_FOUND", "No PoW v2 nonce found within the configured attempt limit.");
}
