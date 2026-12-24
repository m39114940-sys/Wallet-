#!/usr/bin/env node
// Offline operator tool for internal trust-anchor key provisioning and rotation.
// It uses only local files and Ed25519 signatures. It makes no network calls.
// Production anchor signing stays disabled until the design is built end to end,
// reviewed, and the owner approves the real anchor set.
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
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as signEd25519,
  verify as verifyEd25519,
} from "node:crypto";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { canonicalJson } from "../chain/crypto.js";
import { parseJsonWithoutDuplicateKeys } from "../node/strict-json.js";
import { anchorRevocationSigningBytes } from "../node/anchor-quorum-store.js";

const KEY_PROTOCOL = "SNN-ANCHOR-KEY-V1";
const ENTRY_PROTOCOL = "SNN-ANCHOR-MANIFEST-ENTRY-V1";
const MANIFEST_PROTOCOL = "SNN-ANCHOR-MANIFEST-V1";
const ENTRY_DOMAIN = Buffer.from("SNN-INTERNAL-TRUST-ANCHOR-MANIFEST-ENTRY-V1\n", "utf8");
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const MAX_SMALL_FILE_BYTES = 256 * 1024;
// POSIX permission bits do not exist on Windows; enforce them only where the platform reports them.
const ENFORCE_POSIX_MODES = process.platform !== "win32";
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
const HASH = /^[0-9a-f]{64}$/;
const SIGNATURE = /^[0-9a-f]{128}$/;
const IDENTIFIER = /^[A-Za-z0-9._:-]{1,128}$/;

const KEY_KEYS = Object.freeze([
  "protocol", "anchorId", "operatorId", "operatorName", "publicKey",
  "keyEpoch", "createdAt", "privateKeyPem",
]);
const ENTRY_UNSIGNED_KEYS = Object.freeze([
  "protocol", "anchorId", "operatorId", "operatorName", "publicKey",
  "createdAt", "keyEpoch",
]);
const ENTRY_KEYS = Object.freeze([...ENTRY_UNSIGNED_KEYS, "selfSignature"]);
const MANIFEST_KEYS = Object.freeze([
  "protocol", "schemaVersion", "revision", "entries", "revocations",
]);
const REVOCATION_KEYS = Object.freeze([
  "anchorId", "keyEpoch", "publicKey", "revokedAt", "reason", "selfSignature",
]);

export class AnchorKeyToolError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = "AnchorKeyToolError";
    this.code = code;
  }
}

function fail(code, message) {
  throw new AnchorKeyToolError(code, message ?? code);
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
      own.length !== keys.length ||
      own.some((key) => typeof key !== "string" || !keys.includes(key))) {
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

function validateIdentifier(value, code) {
  if (typeof value !== "string" || !IDENTIFIER.test(value)) fail(code);
}

function validateOperatorName(value, code) {
  if (typeof value !== "string" || value.length < 1 || value.length > 128 ||
      value.trim().length !== value.length || /[\u0000-\u001f\u007f]/.test(value)) {
    fail(code);
  }
}

function validateHash(value, code) {
  if (typeof value !== "string" || !HASH.test(value)) fail(code);
}

function validateSignature(value, code) {
  if (typeof value !== "string" || !SIGNATURE.test(value)) fail(code);
}

function normalizeTimestamp(value, code) {
  if (typeof value !== "string" || value.length < 1 || value.length > 40) fail(code);
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) fail(code);
  return new Date(milliseconds).toISOString();
}

function validateCanonicalTimestamp(value, code) {
  if (typeof value !== "string" || value.length < 1 || value.length > 40) fail(code);
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds) || new Date(milliseconds).toISOString() !== value) fail(code);
}

function validateReason(value, code) {
  if (typeof value !== "string" || value.length < 1 || value.length > 512 ||
      value.trim().length === 0 || /[\u0000-\u001f\u007f]/.test(value)) {
    fail(code);
  }
}

function validateEpoch(value, code) {
  if (!Number.isSafeInteger(value) || value < 1) fail(code);
}

function publicKeyHexFromKeyObject(keyObject) {
  const exported = keyObject.export({ format: "der", type: "spki" });
  if (!Buffer.isBuffer(exported) || exported.length < 32) fail("ANCHOR_KEY_INVALID");
  return exported.subarray(-32).toString("hex");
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

function entrySigningBytes(unsigned) {
  return Buffer.concat([
    ENTRY_DOMAIN,
    Buffer.from(canonicalJson(unsigned), "utf8"),
  ]);
}

function readStrictJson(path, maxBytes, code) {
  let fd;
  try {
    const before = lstatSync(path);
    if (!before.isFile() || before.isSymbolicLink()) fail(code);
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size < 1 || opened.size > maxBytes ||
        opened.dev !== before.dev || opened.ino !== before.ino) {
      fail(code);
    }
    return parseJsonWithoutDuplicateKeys(readFileSync(fd, "utf8"));
  } catch (error) {
    if (error instanceof AnchorKeyToolError) throw error;
    fail(code);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function writeAll(fd, text) {
  const bytes = Buffer.from(text, "utf8");
  let offset = 0;
  while (offset < bytes.length) {
    const written = writeSync(fd, bytes, offset, bytes.length - offset);
    if (written <= 0) throw new Error("short write");
    offset += written;
  }
}

function writeNewFile(path, text, mode, code) {
  const target = resolve(path);
  let fd;
  let created = false;
  try {
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    fd = openSync(target,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL |
      (constants.O_NOFOLLOW ?? 0), ENFORCE_POSIX_MODES ? 0o600 : 0o666);
    created = true;
    if (ENFORCE_POSIX_MODES) fchmodSync(fd, mode);
    writeAll(fd, text);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
    if (created) {
      try { unlinkSync(target); } catch { /* best effort */ }
    }
    if (error?.code === "EEXIST") fail("ANCHOR_OUTPUT_EXISTS");
    if (error instanceof AnchorKeyToolError) throw error;
    fail(code);
  }
  return target;
}

function writePrivateKeyFile(path, text) {
  return writeNewFile(path, text, 0o600, "ANCHOR_KEY_WRITE_FAILED");
}

function readKeyFile(path) {
  let stat;
  try { stat = lstatSync(path); } catch { fail("ANCHOR_KEY_FILE_INVALID"); }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 1 || stat.size > MAX_SMALL_FILE_BYTES ||
      (ENFORCE_POSIX_MODES && (stat.mode & 0o077) !== 0)) {
    fail("ANCHOR_KEY_FILE_INVALID");
  }
  const raw = exactObject(
    readStrictJson(path, MAX_SMALL_FILE_BYTES, "ANCHOR_KEY_FILE_INVALID"),
    KEY_KEYS,
    "ANCHOR_KEY_FILE_INVALID",
  );
  if (raw.protocol !== KEY_PROTOCOL ||
      typeof raw.operatorName !== "string" || typeof raw.privateKeyPem !== "string" ||
      raw.privateKeyPem.length < 1 || raw.privateKeyPem.length > 16 * 1024) {
    fail("ANCHOR_KEY_FILE_INVALID");
  }
  validateIdentifier(raw.anchorId, "ANCHOR_KEY_FILE_INVALID");
  validateIdentifier(raw.operatorId, "ANCHOR_KEY_FILE_INVALID");
  validateOperatorName(raw.operatorName, "ANCHOR_KEY_FILE_INVALID");
  validateHash(raw.publicKey, "ANCHOR_KEY_FILE_INVALID");
  validateEpoch(raw.keyEpoch, "ANCHOR_KEY_FILE_INVALID");
  validateCanonicalTimestamp(raw.createdAt, "ANCHOR_KEY_FILE_INVALID");
  let privateKey;
  try {
    privateKey = createPrivateKey(raw.privateKeyPem);
  } catch {
    fail("ANCHOR_KEY_FILE_INVALID");
  }
  if (privateKey.asymmetricKeyType !== "ed25519") fail("ANCHOR_KEY_FILE_INVALID");
  if (publicKeyHexFromKeyObject(createPublicKey(privateKey)) !== raw.publicKey) {
    fail("ANCHOR_KEY_MISMATCH");
  }
  return Object.freeze({
    anchorId: raw.anchorId,
    operatorId: raw.operatorId,
    operatorName: raw.operatorName,
    publicKey: raw.publicKey,
    keyEpoch: raw.keyEpoch,
    createdAt: raw.createdAt,
    privateKey,
  });
}

function makeEntry(key, createdAt) {
  const unsigned = {
    protocol: ENTRY_PROTOCOL,
    anchorId: key.anchorId,
    operatorId: key.operatorId,
    operatorName: key.operatorName,
    publicKey: key.publicKey,
    createdAt,
    keyEpoch: key.keyEpoch,
  };
  const selfSignature = signEd25519(null, entrySigningBytes(unsigned), key.privateKey).toString("hex");
  return Object.freeze({ ...unsigned, selfSignature });
}

function validateEntry(raw) {
  const entry = exactObject(raw, ENTRY_KEYS, "ANCHOR_MANIFEST_ENTRY_INVALID");
  if (entry.protocol !== ENTRY_PROTOCOL) fail("ANCHOR_MANIFEST_ENTRY_INVALID");
  validateIdentifier(entry.anchorId, "ANCHOR_MANIFEST_ENTRY_INVALID");
  validateIdentifier(entry.operatorId, "ANCHOR_MANIFEST_ENTRY_INVALID");
  validateOperatorName(entry.operatorName, "ANCHOR_MANIFEST_ENTRY_INVALID");
  validateHash(entry.publicKey, "ANCHOR_MANIFEST_ENTRY_INVALID");
  validateCanonicalTimestamp(entry.createdAt, "ANCHOR_MANIFEST_ENTRY_INVALID");
  validateEpoch(entry.keyEpoch, "ANCHOR_MANIFEST_ENTRY_INVALID");
  validateSignature(entry.selfSignature, "ANCHOR_MANIFEST_ENTRY_INVALID");
  const unsigned = {};
  for (const key of ENTRY_UNSIGNED_KEYS) unsigned[key] = entry[key];
  if (!verifySignature(entry.publicKey, entrySigningBytes(unsigned), entry.selfSignature)) {
    fail("ANCHOR_MANIFEST_SIGNATURE_INVALID");
  }
  return Object.freeze({ ...entry });
}

function validateRevocation(raw) {
  const revocation = exactObject(raw, REVOCATION_KEYS, "ANCHOR_MANIFEST_REVOCATION_INVALID");
  validateIdentifier(revocation.anchorId, "ANCHOR_MANIFEST_REVOCATION_INVALID");
  validateEpoch(revocation.keyEpoch, "ANCHOR_MANIFEST_REVOCATION_INVALID");
  validateHash(revocation.publicKey, "ANCHOR_MANIFEST_REVOCATION_INVALID");
  validateCanonicalTimestamp(revocation.revokedAt, "ANCHOR_MANIFEST_REVOCATION_INVALID");
  validateReason(revocation.reason, "ANCHOR_MANIFEST_REVOCATION_INVALID");
  validateSignature(revocation.selfSignature, "ANCHOR_MANIFEST_REVOCATION_INVALID");
  let bytes;
  try {
    bytes = anchorRevocationSigningBytes({
      anchorId: revocation.anchorId,
      keyEpoch: revocation.keyEpoch,
      publicKey: revocation.publicKey,
      revokedAt: revocation.revokedAt,
      reason: revocation.reason,
    });
  } catch {
    fail("ANCHOR_MANIFEST_REVOCATION_INVALID");
  }
  if (!verifySignature(revocation.publicKey, bytes, revocation.selfSignature)) {
    fail("ANCHOR_MANIFEST_REVOCATION_SIGNATURE_INVALID");
  }
  return Object.freeze({ ...revocation });
}

function verifyManifestInternal(raw, previousRaw = null) {
  const manifest = exactObject(raw, MANIFEST_KEYS, "ANCHOR_MANIFEST_INVALID");
  if (manifest.protocol !== MANIFEST_PROTOCOL || manifest.schemaVersion !== 1 ||
      !Number.isSafeInteger(manifest.revision) || manifest.revision < 1 ||
      !Array.isArray(manifest.entries) || !Array.isArray(manifest.revocations)) {
    fail("ANCHOR_MANIFEST_INVALID");
  }
  if (manifest.entries.length < 1 || manifest.entries.length > 4096 ||
      manifest.revocations.length > 4096) {
    fail("ANCHOR_MANIFEST_INVALID");
  }
  const entries = manifest.entries.map(validateEntry);
  const revocations = manifest.revocations.map(validateRevocation);

  const byAnchor = new Map();
  const publicKeys = new Map();
  for (const entry of entries) {
    if (publicKeys.has(entry.publicKey)) fail("ANCHOR_MANIFEST_DUPLICATE_KEY");
    publicKeys.set(entry.publicKey, entry);
    const history = byAnchor.get(entry.anchorId) ?? [];
    if (history.some((older) => older.keyEpoch === entry.keyEpoch)) {
      fail("ANCHOR_MANIFEST_EPOCH_REPLAY");
    }
    history.push(entry);
    byAnchor.set(entry.anchorId, history);
  }
  for (const [anchorId, unsorted] of byAnchor) {
    const history = unsorted.slice().sort((left, right) => left.keyEpoch - right.keyEpoch);
    if (history[0].keyEpoch !== 1) fail("ANCHOR_MANIFEST_EPOCH_GAP");
    for (let index = 1; index < history.length; index += 1) {
      if (history[index].keyEpoch !== history[index - 1].keyEpoch + 1) {
        fail("ANCHOR_MANIFEST_EPOCH_GAP");
      }
    }
    const first = history[0];
    for (const entry of history) {
      if (entry.operatorId !== first.operatorId || entry.operatorName !== first.operatorName) {
        fail("ANCHOR_MANIFEST_OPERATOR_MISMATCH");
      }
    }
    byAnchor.set(anchorId, history);
  }

  const revokedByAnchor = new Map();
  for (const revocation of revocations) {
    const history = byAnchor.get(revocation.anchorId);
    if (!history) fail("ANCHOR_MANIFEST_REVOCATION_UNKNOWN_ANCHOR");
    if (revokedByAnchor.has(revocation.anchorId)) fail("ANCHOR_MANIFEST_REVOCATION_DUPLICATE");
    const current = history[history.length - 1];
    if (revocation.keyEpoch !== current.keyEpoch) {
      fail("ANCHOR_MANIFEST_REVOCATION_EPOCH_MISMATCH");
    }
    if (revocation.publicKey !== current.publicKey) {
      fail("ANCHOR_MANIFEST_REVOCATION_KEY_MISMATCH");
    }
    revokedByAnchor.set(revocation.anchorId, revocation);
  }

  const normalized = {
    protocol: MANIFEST_PROTOCOL,
    schemaVersion: 1,
    revision: manifest.revision,
    entries: entries.slice().sort((left, right) => {
      if (left.anchorId !== right.anchorId) return left.anchorId < right.anchorId ? -1 : 1;
      return left.keyEpoch - right.keyEpoch;
    }),
    revocations: revocations.slice().sort((left, right) => {
      if (left.anchorId !== right.anchorId) return left.anchorId < right.anchorId ? -1 : 1;
      return left.keyEpoch - right.keyEpoch;
    }),
  };

  if (previousRaw !== null) {
    const previous = verifyManifestInternal(previousRaw, null);
    if (normalized.revision <= previous.manifest.revision) {
      fail("ANCHOR_MANIFEST_REVISION_ROLLBACK");
    }
    const currentEntries = new Map(normalized.entries.map((entry) =>
      [`${entry.anchorId}:${entry.keyEpoch}`, canonicalJson(entry)]));
    for (const oldEntry of previous.manifest.entries) {
      const key = `${oldEntry.anchorId}:${oldEntry.keyEpoch}`;
      if (!currentEntries.has(key)) fail("ANCHOR_MANIFEST_EPOCH_ROLLBACK");
      if (currentEntries.get(key) !== canonicalJson(oldEntry)) fail("ANCHOR_MANIFEST_HISTORY_REWRITTEN");
    }
    const currentRevocations = new Map(normalized.revocations.map((revocation) =>
      [revocation.anchorId, canonicalJson(revocation)]));
    for (const oldRevocation of previous.manifest.revocations) {
      if (!currentRevocations.has(oldRevocation.anchorId)) fail("ANCHOR_MANIFEST_HISTORY_REWRITTEN");
      if (currentRevocations.get(oldRevocation.anchorId) !== canonicalJson(oldRevocation)) {
        fail("ANCHOR_MANIFEST_HISTORY_REWRITTEN");
      }
    }
    for (const [anchorId, oldHistory] of previous.byAnchor) {
      const currentHistory = byAnchor.get(anchorId);
      if (!currentHistory || currentHistory[currentHistory.length - 1].keyEpoch <
          oldHistory[oldHistory.length - 1].keyEpoch) {
        fail("ANCHOR_MANIFEST_EPOCH_ROLLBACK");
      }
    }
  }

  const anchors = [...byAnchor.entries()].map(([anchorId, history]) => {
    const current = history[history.length - 1];
    return Object.freeze({
      anchorId,
      operatorId: current.operatorId,
      operatorName: current.operatorName,
      publicKey: current.publicKey,
      currentEpoch: current.keyEpoch,
      revoked: revokedByAnchor.has(anchorId),
    });
  });
  return {
    manifest: normalized,
    byAnchor,
    revokedByAnchor,
    summary: {
      valid: true,
      protocol: MANIFEST_PROTOCOL,
      schemaVersion: 1,
      revision: normalized.revision,
      entries: normalized.entries.length,
      revocations: normalized.revocations.length,
      anchors,
      revokedAnchors: [...revokedByAnchor.keys()].sort(),
    },
  };
}

export function verifyManifest(raw, previousRaw = null) {
  return verifyManifestInternal(raw, previousRaw);
}

function readManifest(path, code) {
  return readStrictJson(path, MAX_MANIFEST_BYTES, code);
}

function parseArgs(argv) {
  const command = argv[0];
  const allowed = {
    generate: new Set(["--key-file", "--anchor-id", "--operator-id", "--operator-name", "--epoch", "--created-at"]),
    entry: new Set(["--key-file", "--created-at", "--out"]),
    init: new Set(["--entry", "--out"]),
    verify: new Set(["--manifest", "--previous"]),
    rotate: new Set(["--manifest", "--key-file", "--created-at", "--out"]),
    revoke: new Set(["--manifest", "--key-file", "--reason", "--revoked-at", "--out"]),
  };
  if (!Object.hasOwn(allowed, command)) {
    fail("ANCHOR_TOOL_USAGE", "usage: anchor-key-tool <generate|entry|init|verify|rotate|revoke> [options]");
  }
  const options = { entry: [] };
  for (let index = 1; index < argv.length; index += 1) {
    const option = argv[index];
    if (!allowed[command].has(option)) fail("ANCHOR_TOOL_USAGE", `unknown option: ${option}`);
    const value = argv[++index];
    if (value === undefined || value.startsWith("--")) {
      fail("ANCHOR_TOOL_USAGE", `missing value for ${option}`);
    }
    if (option === "--entry") {
      options.entry.push(value);
      continue;
    }
    const name = option.slice(2);
    if (Object.hasOwn(options, name)) fail("ANCHOR_TOOL_USAGE", `duplicate option: ${option}`);
    options[name] = value;
  }
  return { command, options };
}

function requireOption(options, name) {
  if (typeof options[name] !== "string" || options[name].length === 0) {
    fail("ANCHOR_TOOL_USAGE", `--${name} is required`);
  }
  return options[name];
}

function emit(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function run(argv) {
  const { command, options } = parseArgs(argv);
  if (command === "generate") {
    const keyFile = requireOption(options, "key-file");
    const anchorId = requireOption(options, "anchor-id");
    const operatorId = requireOption(options, "operator-id");
    const operatorName = requireOption(options, "operator-name");
    validateIdentifier(anchorId, "ANCHOR_KEY_ARGUMENT_INVALID");
    validateIdentifier(operatorId, "ANCHOR_KEY_ARGUMENT_INVALID");
    validateOperatorName(operatorName, "ANCHOR_KEY_ARGUMENT_INVALID");
    const keyEpoch = options.epoch === undefined ? 1 : Number(options.epoch);
    validateEpoch(keyEpoch, "ANCHOR_KEY_ARGUMENT_INVALID");
    const createdAt = options["created-at"] === undefined
      ? new Date().toISOString()
      : normalizeTimestamp(options["created-at"], "ANCHOR_KEY_ARGUMENT_INVALID");
    const pair = generateKeyPairSync("ed25519");
    const publicKey = publicKeyHexFromKeyObject(pair.publicKey);
    const privateKeyPem = pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    const record = {
      protocol: KEY_PROTOCOL,
      anchorId,
      operatorId,
      operatorName,
      publicKey,
      keyEpoch,
      createdAt,
      privateKeyPem,
    };
    const written = writePrivateKeyFile(keyFile, `${JSON.stringify(record, null, 2)}\n`);
    emit({
      event: "anchor-key-generated",
      anchorId,
      operatorId,
      operatorName,
      publicKey,
      keyEpoch,
      createdAt,
      keyFile: written,
      fileMode: "0600",
    });
    return;
  }

  if (command === "entry") {
    const key = readKeyFile(requireOption(options, "key-file"));
    const createdAt = options["created-at"] === undefined
      ? key.createdAt
      : normalizeTimestamp(options["created-at"], "ANCHOR_MANIFEST_ENTRY_INVALID");
    const entry = makeEntry(key, createdAt);
    validateEntry(entry);
    if (options.out !== undefined) {
      const written = writeNewFile(options.out, `${JSON.stringify(entry, null, 2)}\n`, 0o644, "ANCHOR_OUTPUT_WRITE_FAILED");
      emit({ event: "anchor-manifest-entry-written", anchorId: entry.anchorId, keyEpoch: entry.keyEpoch, entryFile: written });
    } else {
      emit(entry);
    }
    return;
  }

  if (command === "init") {
    if (options.entry.length < 1) fail("ANCHOR_TOOL_USAGE", "at least one --entry is required");
    const out = requireOption(options, "out");
    const entries = options.entry.map((path) => validateEntry(
      readStrictJson(path, MAX_SMALL_FILE_BYTES, "ANCHOR_MANIFEST_ENTRY_INVALID"),
    ));
    const manifest = {
      protocol: MANIFEST_PROTOCOL,
      schemaVersion: 1,
      revision: 1,
      entries: entries.slice().sort((left, right) => {
        if (left.anchorId !== right.anchorId) return left.anchorId < right.anchorId ? -1 : 1;
        return left.keyEpoch - right.keyEpoch;
      }),
      revocations: [],
    };
    const verified = verifyManifestInternal(manifest, null);
    const written = writeNewFile(out, `${JSON.stringify(verified.manifest, null, 2)}\n`, 0o644, "ANCHOR_OUTPUT_WRITE_FAILED");
    emit({ ...verified.summary, manifestFile: written });
    return;
  }

  if (command === "verify") {
    const manifestPath = requireOption(options, "manifest");
    const raw = readManifest(manifestPath, "ANCHOR_MANIFEST_INVALID");
    const previous = options.previous === undefined
      ? null
      : readManifest(options.previous, "ANCHOR_MANIFEST_INVALID");
    const verified = verifyManifestInternal(raw, previous);
    emit(verified.summary);
    return;
  }

  if (command === "rotate") {
    const manifestPath = requireOption(options, "manifest");
    const out = requireOption(options, "out");
    const oldRaw = readManifest(manifestPath, "ANCHOR_MANIFEST_INVALID");
    const old = verifyManifestInternal(oldRaw, null);
    const key = readKeyFile(requireOption(options, "key-file"));
    const history = old.byAnchor.get(key.anchorId);
    if (!history) fail("ANCHOR_ROTATE_UNKNOWN_ANCHOR");
    if (old.revokedByAnchor.has(key.anchorId)) fail("ANCHOR_ROTATE_REVOKED");
    const current = history[history.length - 1];
    if (key.operatorId !== current.operatorId || key.operatorName !== current.operatorName) {
      fail("ANCHOR_MANIFEST_OPERATOR_MISMATCH");
    }
    if (key.keyEpoch !== current.keyEpoch + 1) fail("ANCHOR_MANIFEST_EPOCH_GAP");
    if (old.manifest.entries.some((entry) => entry.publicKey === key.publicKey)) {
      fail("ANCHOR_MANIFEST_DUPLICATE_KEY");
    }
    const createdAt = options["created-at"] === undefined
      ? key.createdAt
      : normalizeTimestamp(options["created-at"], "ANCHOR_MANIFEST_ENTRY_INVALID");
    const entry = makeEntry(key, createdAt);
    validateEntry(entry);
    const manifest = {
      protocol: MANIFEST_PROTOCOL,
      schemaVersion: 1,
      revision: old.manifest.revision + 1,
      entries: [...old.manifest.entries, entry],
      revocations: old.manifest.revocations,
    };
    const verified = verifyManifestInternal(manifest, oldRaw);
    const written = writeNewFile(out, `${JSON.stringify(verified.manifest, null, 2)}\n`, 0o644, "ANCHOR_OUTPUT_WRITE_FAILED");
    emit({ ...verified.summary, manifestFile: written });
    return;
  }

  if (command === "revoke") {
    const manifestPath = requireOption(options, "manifest");
    const out = requireOption(options, "out");
    const reason = requireOption(options, "reason");
    validateReason(reason, "ANCHOR_MANIFEST_REVOCATION_INVALID");
    const oldRaw = readManifest(manifestPath, "ANCHOR_MANIFEST_INVALID");
    const old = verifyManifestInternal(oldRaw, null);
    const key = readKeyFile(requireOption(options, "key-file"));
    const history = old.byAnchor.get(key.anchorId);
    if (!history) fail("ANCHOR_REVOKE_UNKNOWN_ANCHOR");
    if (old.revokedByAnchor.has(key.anchorId)) fail("ANCHOR_ALREADY_REVOKED");
    const current = history[history.length - 1];
    if (key.keyEpoch !== current.keyEpoch || key.publicKey !== current.publicKey ||
        key.operatorId !== current.operatorId || key.operatorName !== current.operatorName) {
      fail("ANCHOR_REVOKE_KEY_MISMATCH");
    }
    const revokedAt = options["revoked-at"] === undefined
      ? new Date().toISOString()
      : normalizeTimestamp(options["revoked-at"], "ANCHOR_MANIFEST_REVOCATION_INVALID");
    const unsigned = {
      anchorId: current.anchorId,
      keyEpoch: current.keyEpoch,
      publicKey: current.publicKey,
      revokedAt,
      reason,
    };
    const selfSignature = signEd25519(null, anchorRevocationSigningBytes(unsigned), key.privateKey).toString("hex");
    const revocation = { ...unsigned, selfSignature };
    validateRevocation(revocation);
    const manifest = {
      protocol: MANIFEST_PROTOCOL,
      schemaVersion: 1,
      revision: old.manifest.revision + 1,
      entries: old.manifest.entries,
      revocations: [...old.manifest.revocations, revocation],
    };
    const verified = verifyManifestInternal(manifest, oldRaw);
    const written = writeNewFile(out, `${JSON.stringify(verified.manifest, null, 2)}\n`, 0o644, "ANCHOR_OUTPUT_WRITE_FAILED");
    emit({ ...verified.summary, manifestFile: written });
    return;
  }
}

const invokedDirectly = process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (invokedDirectly) {
  try {
    run(process.argv.slice(2));
  } catch (error) {
    const code = error instanceof AnchorKeyToolError ? error.code : "ANCHOR_TOOL_ERROR";
    process.stderr.write(`${JSON.stringify({ event: "anchor-key-tool-error", code, message: error.message })}\n`);
    process.exitCode = 2;
  }
}
