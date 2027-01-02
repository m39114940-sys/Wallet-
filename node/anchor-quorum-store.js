// Isolated internal trust-anchor checkpoint verifier and store.
//
// A checkpoint commits to a monotonic security counter and StateRoot for one chain,
// and carries Ed25519 signatures from independent anchors pinned in a majority-quorum
// policy. This module is not wired into block headers, consensus, or validator signing.
// Production signing stays disabled until the design is implemented end to end and reviewed.
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { createHash, createPublicKey, verify as verifyEd25519 } from "node:crypto";
import { dirname, resolve } from "node:path";
import { canonicalJson } from "../chain/crypto.js";
import { atomicWriteHighWater, highWaterPath, loadHighWater, sha256Hex, verifyHighWater } from "./atomic-store-file.js";

export const ANCHOR_CHECKPOINT_PROTOCOL = "SNN-ANCHOR-CHECKPOINT-V1";
const SIGNING_DOMAIN = Buffer.from("SNN-INTERNAL-TRUST-ANCHOR-CHECKPOINT-V1\n", "utf8");
const REVOCATION_DOMAIN = Buffer.from("SNN-INTERNAL-TRUST-ANCHOR-REVOCATION-V1\n", "utf8");
const RECORD_DOMAIN = "SNN-INTERNAL-TRUST-ANCHOR-RECORD-V1\n";
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const ZERO_HASH = "0".repeat(64);
const HASH = /^[0-9a-f]{64}$/;
const SIGNATURE = /^[0-9a-f]{128}$/;
const IDENTIFIER = /^[A-Za-z0-9._:-]{1,128}$/;
const MIN_ANCHORS = 3;
const MAX_ANCHORS = 64;
const MAX_RECORDS_DEFAULT = 10_000;
const MAX_RECORDS = 100_000;

const POLICY_KEYS = Object.freeze(["version", "threshold", "anchors"]);
const ANCHOR_KEYS = Object.freeze(["anchorId", "operatorId", "publicKey"]);
const PAYLOAD_KEYS = Object.freeze([
  "protocol", "anchorSetVersion", "chainId", "genesisHash", "counter", "height",
  "blockHash", "stateRoot", "previousCheckpointHash",
]);
const ENVELOPE_KEYS = Object.freeze(["payload", "signatures"]);
const SIGNATURE_KEYS = Object.freeze(["anchorId", "signature"]);
const RECORD_KEYS = Object.freeze([
  "schemaVersion", "sequence", "previousRecordHash", "checkpointHash", "checkpoint", "recordHash",
]);
const VERIFY_OPTION_KEYS = Object.freeze(["policy", "chainId", "genesisHash", "stateRoot", "highest"]);
const VERIFY_OPTION_OPTIONAL_KEYS = Object.freeze(["revocations"]);
const REVOCATION_UNSIGNED_KEYS = Object.freeze(["anchorId", "keyEpoch", "publicKey", "revokedAt", "reason"]);
const REVOCATION_KEYS = Object.freeze([...REVOCATION_UNSIGNED_KEYS, "selfSignature"]);
const ACCEPT_OPTION_KEYS = Object.freeze(["stateRoot"]);
const MAX_REVOCATIONS = 4096;

export class AnchorQuorumError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = "AnchorQuorumError";
    this.code = code;
  }
}

function fail(code, message) {
  throw new AnchorQuorumError(code, message ?? code);
}

function exactObject(value, keys, code) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail(code);
  let prototype;
  let own;
  try {
    prototype = Object.getPrototypeOf(value);
    own = Reflect.ownKeys(value);
  } catch {
    fail(code);
  }
  if ((prototype !== Object.prototype && prototype !== null) ||
      own.length !== keys.length || own.some((key) => typeof key !== "string" || !keys.includes(key))) {
    fail(code);
  }
  const copy = {};
  for (const key of keys) {
    let descriptor;
    try { descriptor = Object.getOwnPropertyDescriptor(value, key); } catch { fail(code); }
    if (!descriptor || descriptor.enumerable !== true || !Object.hasOwn(descriptor, "value")) fail(code);
    copy[key] = descriptor.value;
  }
  return copy;
}

function exactObjectWithOptional(value, requiredKeys, optionalKeys, code) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail(code);
  let prototype;
  let own;
  try {
    prototype = Object.getPrototypeOf(value);
    own = Reflect.ownKeys(value);
  } catch {
    fail(code);
  }
  if ((prototype !== Object.prototype && prototype !== null) ||
      own.some((key) => typeof key !== "string" ||
        (!requiredKeys.includes(key) && !optionalKeys.includes(key)))) {
    fail(code);
  }
  const copy = {};
  for (const key of requiredKeys) {
    let descriptor;
    try { descriptor = Object.getOwnPropertyDescriptor(value, key); } catch { fail(code); }
    if (!descriptor || descriptor.enumerable !== true || !Object.hasOwn(descriptor, "value")) fail(code);
    copy[key] = descriptor.value;
  }
  for (const key of optionalKeys) {
    let descriptor;
    try { descriptor = Object.getOwnPropertyDescriptor(value, key); } catch { fail(code); }
    if (descriptor === undefined) continue;
    if (descriptor.enumerable !== true || !Object.hasOwn(descriptor, "value")) fail(code);
    copy[key] = descriptor.value;
  }
  return copy;
}

function freezeDeep(value) {
  if (value !== null && typeof value === "object") {
    for (const key of Object.keys(value)) freezeDeep(value[key]);
    Object.freeze(value);
  }
  return value;
}

function validateHash(value, code) {
  if (typeof value !== "string" || !HASH.test(value)) fail(code);
}

function validateChainId(value, code) {
  if (typeof value !== "string" || value.length < 1 || value.length > 128) fail(code);
}

function recordHash(body) {
  return createHash("sha256").update(RECORD_DOMAIN, "utf8")
    .update(canonicalJson(body), "utf8").digest("hex");
}

function validatePolicy(policy) {
  const raw = exactObject(policy, POLICY_KEYS, "ANCHOR_POLICY_INVALID");
  if (!Number.isSafeInteger(raw.version) || raw.version < 1 ||
      !Array.isArray(raw.anchors) || raw.anchors.length < MIN_ANCHORS ||
      raw.anchors.length > MAX_ANCHORS) {
    fail("ANCHOR_POLICY_INVALID");
  }
  if (!Number.isSafeInteger(raw.threshold) || raw.threshold < 1 ||
      raw.threshold > raw.anchors.length || raw.threshold * 2 <= raw.anchors.length) {
    fail("ANCHOR_POLICY_THRESHOLD_INVALID");
  }
  const anchors = [];
  const byId = new Map();
  const operatorIds = new Set();
  const publicKeys = new Set();
  for (const rawAnchor of raw.anchors) {
    const anchor = exactObject(rawAnchor, ANCHOR_KEYS, "ANCHOR_POLICY_INVALID");
    if (typeof anchor.anchorId !== "string" || !IDENTIFIER.test(anchor.anchorId) ||
        typeof anchor.operatorId !== "string" || !IDENTIFIER.test(anchor.operatorId) ||
        typeof anchor.publicKey !== "string" || !HASH.test(anchor.publicKey)) {
      fail("ANCHOR_POLICY_INVALID");
    }
    if (byId.has(anchor.anchorId) || operatorIds.has(anchor.operatorId) || publicKeys.has(anchor.publicKey)) {
      fail("ANCHOR_POLICY_INDEPENDENCE_INVALID");
    }
    const frozen = Object.freeze({
      anchorId: anchor.anchorId,
      operatorId: anchor.operatorId,
      publicKey: anchor.publicKey,
    });
    anchors.push(frozen);
    byId.set(frozen.anchorId, frozen);
    operatorIds.add(frozen.operatorId);
    publicKeys.add(frozen.publicKey);
  }
  return Object.freeze({
    version: raw.version,
    threshold: raw.threshold,
    anchors: Object.freeze(anchors),
    byId,
  });
}

function validatePayload(payload) {
  const raw = exactObject(payload, PAYLOAD_KEYS, "ANCHOR_CHECKPOINT_INVALID");
  if (raw.protocol !== ANCHOR_CHECKPOINT_PROTOCOL ||
      !Number.isSafeInteger(raw.anchorSetVersion) || raw.anchorSetVersion < 1 ||
      !Number.isSafeInteger(raw.counter) || raw.counter < 1 ||
      !Number.isSafeInteger(raw.height) || raw.height < 0) {
    fail("ANCHOR_CHECKPOINT_INVALID");
  }
  validateChainId(raw.chainId, "ANCHOR_CHECKPOINT_INVALID");
  validateHash(raw.genesisHash, "ANCHOR_CHECKPOINT_INVALID");
  validateHash(raw.blockHash, "ANCHOR_CHECKPOINT_INVALID");
  validateHash(raw.stateRoot, "ANCHOR_CHECKPOINT_INVALID");
  if (raw.previousCheckpointHash !== null) {
    validateHash(raw.previousCheckpointHash, "ANCHOR_CHECKPOINT_INVALID");
  }
  return freezeDeep({
    protocol: raw.protocol,
    anchorSetVersion: raw.anchorSetVersion,
    chainId: raw.chainId,
    genesisHash: raw.genesisHash,
    counter: raw.counter,
    height: raw.height,
    blockHash: raw.blockHash,
    stateRoot: raw.stateRoot,
    previousCheckpointHash: raw.previousCheckpointHash,
  });
}

function validateEnvelope(envelope) {
  const raw = exactObject(envelope, ENVELOPE_KEYS, "ANCHOR_CHECKPOINT_INVALID");
  const payload = validatePayload(raw.payload);
  if (!Array.isArray(raw.signatures)) fail("ANCHOR_CHECKPOINT_INVALID");
  const seen = new Set();
  const signatures = [];
  for (let index = 0; index < raw.signatures.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(raw.signatures, String(index));
    if (!descriptor || descriptor.enumerable !== true || !Object.hasOwn(descriptor, "value")) {
      fail("ANCHOR_CHECKPOINT_INVALID");
    }
    const signature = exactObject(raw.signatures[index], SIGNATURE_KEYS, "ANCHOR_CHECKPOINT_INVALID");
    if (typeof signature.anchorId !== "string" || !IDENTIFIER.test(signature.anchorId) ||
        typeof signature.signature !== "string" || !SIGNATURE.test(signature.signature)) {
      fail("ANCHOR_CHECKPOINT_INVALID");
    }
    if (seen.has(signature.anchorId)) fail("ANCHOR_DUPLICATE_SIGNER");
    seen.add(signature.anchorId);
    signatures.push(Object.freeze({
      anchorId: signature.anchorId,
      signature: signature.signature,
    }));
  }
  if (Reflect.ownKeys(raw.signatures).length !== raw.signatures.length + 1) {
    fail("ANCHOR_CHECKPOINT_INVALID");
  }
  signatures.sort((left, right) => (left.anchorId < right.anchorId ? -1 : left.anchorId > right.anchorId ? 1 : 0));
  return Object.freeze({ payload, signatures: Object.freeze(signatures) });
}

export function anchorCheckpointSigningBytes(payload) {
  const normalized = validatePayload(payload);
  return Buffer.concat([
    SIGNING_DOMAIN,
    Buffer.from(canonicalJson(normalized), "utf8"),
  ]);
}

export function anchorCheckpointHash(payload) {
  const normalized = validatePayload(payload);
  return createHash("sha256").update(anchorCheckpointSigningBytes(normalized)).digest("hex");
}

function validateRevocationFields(raw) {
  validateChainId(raw.anchorId, "ANCHOR_REVOCATION_INVALID");
  if (typeof raw.anchorId !== "string" || !IDENTIFIER.test(raw.anchorId) ||
      !Number.isSafeInteger(raw.keyEpoch) || raw.keyEpoch < 1) {
    fail("ANCHOR_REVOCATION_INVALID");
  }
  validateHash(raw.publicKey, "ANCHOR_REVOCATION_INVALID");
  if (typeof raw.revokedAt !== "string" || raw.revokedAt.length < 1 || raw.revokedAt.length > 40) {
    fail("ANCHOR_REVOCATION_INVALID");
  }
  const milliseconds = Date.parse(raw.revokedAt);
  if (!Number.isFinite(milliseconds) || new Date(milliseconds).toISOString() !== raw.revokedAt) {
    fail("ANCHOR_REVOCATION_INVALID");
  }
  if (typeof raw.reason !== "string" || raw.reason.length < 1 || raw.reason.length > 512 ||
      raw.reason.trim().length === 0 || /[\u0000-\u001f\u007f]/.test(raw.reason)) {
    fail("ANCHOR_REVOCATION_INVALID");
  }
}

export function anchorRevocationSigningBytes(revocation) {
  const raw = exactObject(revocation, REVOCATION_UNSIGNED_KEYS, "ANCHOR_REVOCATION_INVALID");
  validateRevocationFields(raw);
  return Buffer.concat([
    REVOCATION_DOMAIN,
    Buffer.from(canonicalJson(raw), "utf8"),
  ]);
}

export function validateAnchorRevocations(revocations, policy) {
  return validateRevocationsInternal(revocations, validatePolicy(policy));
}

function validateRevocationsInternal(revocations, normalizedPolicy) {
  if (revocations === undefined) return new Set();
  if (!Array.isArray(revocations) || revocations.length > MAX_REVOCATIONS) {
    fail("ANCHOR_REVOCATION_INVALID");
  }
  const revoked = new Set();
  for (let index = 0; index < revocations.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(revocations, String(index));
    if (!descriptor || descriptor.enumerable !== true || !Object.hasOwn(descriptor, "value")) {
      fail("ANCHOR_REVOCATION_INVALID");
    }
    const raw = exactObject(revocations[index], REVOCATION_KEYS, "ANCHOR_REVOCATION_INVALID");
    const unsigned = {};
    for (const key of REVOCATION_UNSIGNED_KEYS) unsigned[key] = raw[key];
    validateRevocationFields(unsigned);
    if (typeof raw.selfSignature !== "string" || !SIGNATURE.test(raw.selfSignature)) {
      fail("ANCHOR_REVOCATION_INVALID");
    }
    const anchor = normalizedPolicy.byId.get(unsigned.anchorId);
    if (!anchor) fail("ANCHOR_REVOCATION_UNKNOWN_ANCHOR");
    if (unsigned.publicKey !== anchor.publicKey) fail("ANCHOR_REVOCATION_KEY_MISMATCH");
    if (revoked.has(unsigned.anchorId)) fail("ANCHOR_REVOCATION_DUPLICATE");
    if (!verifySignature(anchor.publicKey, anchorRevocationSigningBytes(unsigned), raw.selfSignature)) {
      fail("ANCHOR_REVOCATION_SIGNATURE_INVALID");
    }
    revoked.add(unsigned.anchorId);
  }
  return revoked;
}

export function validateAnchorPolicy(policy) {
  return validatePolicy(policy);
}

function verifySignature(publicKeyHex, bytes, signatureHex) {
  try {
    const key = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKeyHex, "hex")]),
      format: "der",
      type: "spki",
    });
    return verifyEd25519(null, bytes, key, Buffer.from(signatureHex, "hex"));
  } catch {
    return false;
  }
}

function normalizeHighest(highest) {
  if (highest === null || highest === undefined) return null;
  if (typeof highest !== "object" || Array.isArray(highest)) fail("ANCHOR_HIGHEST_INVALID");
  let payload;
  try { payload = validatePayload(highest.payload); } catch { fail("ANCHOR_HIGHEST_INVALID"); }
  const hash = anchorCheckpointHash(payload);
  if (highest.hash !== hash) fail("ANCHOR_HIGHEST_INVALID");
  return Object.freeze({ payload, hash });
}

function verifyCheckpointInternal(envelope, {
  policy: normalizedPolicy,
  chainId,
  genesisHash,
  stateRoot = null,
  highest = null,
  revokedAnchorIds = new Set(),
}) {
  validateChainId(chainId, "ANCHOR_VERIFY_OPTIONS_INVALID");
  validateHash(genesisHash, "ANCHOR_VERIFY_OPTIONS_INVALID");
  if (stateRoot !== null) validateHash(stateRoot, "ANCHOR_VERIFY_OPTIONS_INVALID");
  const normalized = validateEnvelope(envelope);
  const { payload, signatures } = normalized;
  if (payload.chainId !== chainId || payload.genesisHash !== genesisHash) {
    fail("ANCHOR_CHAIN_MISMATCH");
  }
  if (payload.anchorSetVersion !== normalizedPolicy.version) {
    fail("ANCHOR_POLICY_VERSION_MISMATCH");
  }
  if (stateRoot !== null && payload.stateRoot !== stateRoot) {
    fail("ANCHOR_STATE_ROOT_MISMATCH");
  }
  const bytes = Buffer.concat([SIGNING_DOMAIN, Buffer.from(canonicalJson(payload), "utf8")]);
  const signers = [];
  const revokedSigners = [];
  for (const entry of signatures) {
    const anchor = normalizedPolicy.byId.get(entry.anchorId);
    if (!anchor) fail("ANCHOR_UNKNOWN_SIGNER");
    if (!verifySignature(anchor.publicKey, bytes, entry.signature)) fail("ANCHOR_SIGNATURE_INVALID");
    if (revokedAnchorIds.has(entry.anchorId)) {
      revokedSigners.push(entry.anchorId);
      continue;
    }
    signers.push(entry.anchorId);
  }
  if (signers.length < normalizedPolicy.threshold) fail("ANCHOR_QUORUM_SHORTFALL");

  const hash = createHash("sha256").update(bytes).digest("hex");
  const prior = normalizeHighest(highest);
  if (prior !== null) {
    if (hash === prior.hash) fail("ANCHOR_CHECKPOINT_DUPLICATE");
    if (payload.counter < prior.payload.counter) fail("ANCHOR_CHECKPOINT_STALE");
    if (payload.counter === prior.payload.counter) fail("ANCHOR_CHECKPOINT_EQUIVOCATION");
    if (payload.previousCheckpointHash !== prior.hash) fail("ANCHOR_CHECKPOINT_PREVIOUS_MISMATCH");
  } else if (payload.previousCheckpointHash !== null) {
    fail("ANCHOR_CHECKPOINT_PREVIOUS_MISMATCH");
  }
  return Object.freeze({
    payload,
    signatures,
    hash,
    signers: Object.freeze(signers.slice().sort()),
    revokedSigners: Object.freeze(revokedSigners.slice().sort()),
    highest: Object.freeze({ payload, signatures, hash }),
  });
}

export function verifyAnchorCheckpoint(envelope, options) {
  const raw = exactObjectWithOptional(
    options,
    VERIFY_OPTION_KEYS,
    VERIFY_OPTION_OPTIONAL_KEYS,
    "ANCHOR_VERIFY_OPTIONS_INVALID",
  );
  validateChainId(raw.chainId, "ANCHOR_VERIFY_OPTIONS_INVALID");
  validateHash(raw.genesisHash, "ANCHOR_VERIFY_OPTIONS_INVALID");
  validateHash(raw.stateRoot, "ANCHOR_VERIFY_OPTIONS_INVALID");
  const normalizedPolicy = validatePolicy(raw.policy);
  const revokedAnchorIds = validateRevocationsInternal(raw.revocations, normalizedPolicy);
  return verifyCheckpointInternal(envelope, {
    policy: normalizedPolicy,
    chainId: raw.chainId,
    genesisHash: raw.genesisHash,
    stateRoot: raw.stateRoot,
    highest: raw.highest,
    revokedAnchorIds,
  });
}

export class AnchorQuorumStore {
  #fd = null;
  #lockFd = null;
  #lockPath;
  #lockIdentity = null;
  #closed = false;
  #failed = false;
  #sequence = 0;
  #lastRecordHash = ZERO_HASH;
  #highest = null;
  #policy;
  #chainId;
  #genesisHash;
  #maxRecords;
  #revokedAnchorIds;
  #sidecarPath;
  #identity;
  #stateText = "";

  constructor(path, {
    policy,
    chainId,
    genesisHash,
    maxRecords = MAX_RECORDS_DEFAULT,
    revocations = undefined,
  } = {}) {
    this.#policy = validatePolicy(policy);
    validateChainId(chainId, "ANCHOR_STORE_CONFIG_INVALID");
    validateHash(genesisHash, "ANCHOR_STORE_CONFIG_INVALID");
    if (typeof path !== "string" || path.length === 0 || path.length > 4096 ||
        !Number.isSafeInteger(maxRecords) || maxRecords < 1 || maxRecords > MAX_RECORDS ||
        process.platform === "win32" || !constants.O_NOFOLLOW) {
      fail("ANCHOR_STORE_CONFIG_INVALID");
    }
    this.#chainId = chainId;
    this.#genesisHash = genesisHash;
    this.#maxRecords = maxRecords;
    this.#revokedAnchorIds = validateRevocationsInternal(revocations, this.#policy);
    const ledgerPath = resolve(path);
    this.#lockPath = ledgerPath + ".lock";
    this.#sidecarPath = highWaterPath(ledgerPath);
    this.#identity = sha256Hex(`anchor-quorum-store:${chainId}:${genesisHash}`);
    let openedFd = null;
    try {
      mkdirSync(dirname(ledgerPath), { recursive: true, mode: 0o700 });
      try {
        this.#lockFd = openSync(this.#lockPath,
          constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      } catch (error) {
        if (error?.code === "EEXIST") fail("ANCHOR_STORE_LOCKED");
        fail("ANCHOR_STORE_IO_ERROR");
      }
      const lockStat = fstatSync(this.#lockFd);
      if (!lockStat.isFile() || lockStat.isSymbolicLink()) fail("ANCHOR_STORE_IO_ERROR");
      fchmodSync(this.#lockFd, 0o600);
      this.#lockIdentity = { dev: lockStat.dev, ino: lockStat.ino };
      writeSync(this.#lockFd, `${process.pid}\n`);
      fsyncSync(this.#lockFd);

      openedFd = openSync(ledgerPath,
        constants.O_CREAT | constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
      const stat = fstatSync(openedFd);
      if (!stat.isFile() || stat.isSymbolicLink()) fail("ANCHOR_STORE_IO_ERROR");
      fchmodSync(openedFd, 0o600);
      const contents = readFileSync(openedFd, "utf8");
      if (contents.length > 0 && !contents.endsWith("\n")) fail("ANCHOR_STORE_CORRUPT");
      const lines = contents.length === 0 ? [] : contents.slice(0, -1).split("\n");
      if (lines.length > this.#maxRecords) fail("ANCHOR_STORE_FULL");
      for (const line of lines) {
        let record;
        try { record = JSON.parse(line); } catch { fail("ANCHOR_STORE_CORRUPT"); }
        this.#loadRecord(record);
      }
      this.#stateText = contents;
      const sidecar = loadHighWater(this.#sidecarPath, {
        store: "anchor-quorum-store",
        identity: this.#identity,
        codes: {
          highwaterTooLarge: "ANCHOR_STORE_SIDECAR_CORRUPT",
          highwaterCorrupt: "ANCHOR_STORE_SIDECAR_CORRUPT",
          identityMismatch: "ANCHOR_STORE_IDENTITY_MISMATCH",
        },
      });
      if (sidecar === null) {
        // Legacy anchor floors predate the high-water sidecar. Adopt the
        // validated ledger and create its sidecar; later rollbacks restore an
        // old ledger while the newer sidecar survives and are refused.
        this.#writeSidecar();
      } else {
        const check = verifyHighWater({
          anchor: sidecar,
          sequence: this.#sequence,
          stateHash: sha256Hex(contents),
          stateExists: true,
          codes: {
            highwaterMissing: "ANCHOR_STORE_SIDECAR_MISSING",
            highwaterCorrupt: "ANCHOR_STORE_SIDECAR_CORRUPT",
            rollback: "ANCHOR_STORE_ROLLBACK",
            stateMissing: "ANCHOR_STORE_ROLLBACK",
            hashMismatch: "ANCHOR_STORE_STATE_HASH_MISMATCH",
          },
        });
        if (check.needsAnchor) this.#writeSidecar();
      }
      this.#fd = openedFd;
      openedFd = null;
    } catch (error) {
      if (openedFd !== null) {
        try { closeSync(openedFd); } catch { /* best effort */ }
      }
      this.#cleanupLock();
      if (error instanceof AnchorQuorumError) throw error;
      if (typeof error?.code === "string" && error.code.startsWith("ANCHOR_STORE_")) fail(error.code);
      fail("ANCHOR_STORE_IO_ERROR");
    }
  }

  #writeSidecar() {
    try {
      atomicWriteHighWater(this.#sidecarPath, {
        store: "anchor-quorum-store",
        identity: this.#identity,
        sequence: this.#sequence,
        stateHash: sha256Hex(this.#stateText),
      });
    } catch {
      this.#failed = true;
      fail("ANCHOR_STORE_WRITE_FAILED");
    }
  }

  #cleanupLock() {
    try {
      if (this.#lockIdentity && lstatSync(this.#lockPath).dev === this.#lockIdentity.dev &&
          lstatSync(this.#lockPath).ino === this.#lockIdentity.ino) {
        unlinkSync(this.#lockPath);
      }
    } catch { /* best effort during failed construction */ }
    if (this.#lockFd !== null) {
      try { closeSync(this.#lockFd); } catch { /* best effort */ }
      this.#lockFd = null;
    }
    this.#lockIdentity = null;
  }

  #loadRecord(record) {
    const raw = exactObject(record, RECORD_KEYS, "ANCHOR_STORE_CORRUPT");
    if (raw.schemaVersion !== 1 || raw.sequence !== this.#sequence + 1 ||
        raw.previousRecordHash !== this.#lastRecordHash) {
      fail("ANCHOR_STORE_CORRUPT");
    }
    const suppliedHash = raw.recordHash;
    validateHash(suppliedHash, "ANCHOR_STORE_CORRUPT");
    const body = {
      schemaVersion: raw.schemaVersion,
      sequence: raw.sequence,
      previousRecordHash: raw.previousRecordHash,
      checkpointHash: raw.checkpointHash,
      checkpoint: raw.checkpoint,
    };
    if (recordHash(body) !== suppliedHash) fail("ANCHOR_STORE_CORRUPT");
    const verified = verifyCheckpointInternal(raw.checkpoint, {
      policy: this.#policy,
      chainId: this.#chainId,
      genesisHash: this.#genesisHash,
      highest: this.#highest,
      revokedAnchorIds: this.#revokedAnchorIds,
    });
    if (verified.hash !== raw.checkpointHash) fail("ANCHOR_STORE_CORRUPT");
    this.#sequence = raw.sequence;
    this.#lastRecordHash = suppliedHash;
    this.#highest = verified.highest;
  }

  #assertOpen() {
    if (this.#closed) fail("ANCHOR_STORE_CLOSED");
    if (this.#failed) fail("ANCHOR_STORE_POISONED");
  }

  #append(checkpoint) {
    if (this.#sequence >= this.#maxRecords) fail("ANCHOR_STORE_FULL");
    const body = {
      schemaVersion: 1,
      sequence: this.#sequence + 1,
      previousRecordHash: this.#lastRecordHash,
      checkpointHash: checkpoint.hash,
      checkpoint: {
        payload: checkpoint.payload,
        signatures: checkpoint.signatures,
      },
    };
    const record = { ...body, recordHash: recordHash(body) };
    const line = JSON.stringify(record) + "\n";
    try {
      let offset = 0;
      while (offset < line.length) {
        const written = writeSync(this.#fd, line.slice(offset), null, "utf8");
        if (written <= 0) fail("ANCHOR_STORE_WRITE_FAILED");
        offset += written;
      }
      fsyncSync(this.#fd);
    } catch {
      this.#failed = true;
      fail("ANCHOR_STORE_WRITE_FAILED");
    }
    this.#sequence = body.sequence;
    this.#lastRecordHash = record.recordHash;
    this.#stateText += line;
    this.#writeSidecar();
    return record;
  }

  get highest() {
    return this.#highest;
  }

  get size() {
    return this.#sequence;
  }

  readHighest() {
    this.#assertOpen();
    return this.#highest;
  }

  accept(envelope, options) {
    this.#assertOpen();
    const raw = exactObject(options, ACCEPT_OPTION_KEYS, "ANCHOR_ACCEPT_OPTIONS_INVALID");
    const verified = verifyCheckpointInternal(envelope, {
      policy: this.#policy,
      chainId: this.#chainId,
      genesisHash: this.#genesisHash,
      stateRoot: raw.stateRoot,
      highest: this.#highest,
      revokedAnchorIds: this.#revokedAnchorIds,
    });
    this.#append(verified);
    this.#highest = verified.highest;
    return this.#highest;
  }

  close() {
    if (this.#closed) return;
    let closeError = null;
    try {
      if (!this.#failed) fsyncSync(this.#fd);
    } catch (error) {
      closeError = error;
    }
    try { closeSync(this.#fd); } catch (error) { closeError ??= error; }
    try {
      if (this.#lockIdentity) {
        const current = lstatSync(this.#lockPath);
        if (current.dev === this.#lockIdentity.dev && current.ino === this.#lockIdentity.ino) {
          unlinkSync(this.#lockPath);
        }
      }
    } catch (error) {
      closeError ??= error;
    }
    try { closeSync(this.#lockFd); } catch (error) { closeError ??= error; }
    this.#fd = null;
    this.#lockFd = null;
    this.#lockIdentity = null;
    this.#closed = true;
    if (closeError) fail("ANCHOR_STORE_IO_ERROR");
  }
}
