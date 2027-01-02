// Wallet custody storage hardening. Atomic writes with backup, recovery from
// corruption, strict input validation, and authenticated encryption at rest.
// Fail-closed. No secret material crosses the wallet boundary.

import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { readFileSync, writeFileSync, renameSync, copyFileSync, existsSync, unlinkSync, fsyncSync, openSync, closeSync, chmodSync } from "node:fs";
import { dirname, basename, join } from "node:path";

export class WalletStorageError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "WalletStorageError";
    this.code = code;
  }
}
const fail = (code, message) => { throw new WalletStorageError(code, message); };

export const WALLET_FORMAT_VERSION = 1;
import { MIN_PASSPHRASE_LENGTH as MIN_PASSWORD_LENGTH, MAX_PASSPHRASE_LENGTH as MAX_PASSWORD_LENGTH } from "../js/passphrase-policy.js";
export { MIN_PASSWORD_LENGTH, MAX_PASSWORD_LENGTH };
export const SCRYPT_N = 16384;
export const SCRYPT_R = 8;
export const SCRYPT_P = 1;
export const KEY_LENGTH = 32;
export const IV_LENGTH = 12;
export const TAG_LENGTH = 16;
export const SALT_LENGTH = 16;

// Strict schema validation for a wallet record (plaintext, pre-encryption).
const WALLET_KEYS = Object.freeze(["version", "createdAt", "accounts", "metadata"]);

export function validateWalletInput(wallet) {
  if (wallet === null || typeof wallet !== "object" || Array.isArray(wallet)) {
    fail("WALLET_INPUT_INVALID", "Wallet must be a plain object.");
  }
  const proto = Object.getPrototypeOf(wallet);
  if (proto !== Object.prototype && proto !== null) fail("WALLET_INPUT_INVALID", "Wallet prototype not permitted.");
  const keys = Object.keys(wallet);
  if (keys.length !== WALLET_KEYS.length || WALLET_KEYS.some((k) => !keys.includes(k))) {
    fail("WALLET_INPUT_INVALID", "Wallet has missing or unexpected fields.");
  }
  if (wallet.version !== WALLET_FORMAT_VERSION) fail("WALLET_VERSION_INVALID", "Unsupported wallet version.");
  if (!Number.isSafeInteger(wallet.createdAt) || wallet.createdAt < 1) fail("WALLET_CREATED_AT_INVALID", "Invalid createdAt.");
  if (!Array.isArray(wallet.accounts)) fail("WALLET_ACCOUNTS_INVALID", "Accounts must be an array.");
  for (const a of wallet.accounts) {
    if (!a || typeof a !== "object" || Array.isArray(a)) fail("WALLET_ACCOUNT_INVALID", "Account invalid.");
    if (typeof a.address !== "string" || a.address.length < 1 || a.address.length > 128) fail("WALLET_ACCOUNT_INVALID", "Account address invalid.");
    if (typeof a.publicKey !== "string" || a.publicKey.length < 1) fail("WALLET_ACCOUNT_INVALID", "Account publicKey invalid.");
    // private key material must never be stored in plaintext wallet record
    if (Object.prototype.hasOwnProperty.call(a, "privateKey") || Object.prototype.hasOwnProperty.call(a, "seed")) {
      fail("WALLET_SECRET_LEAK", "Private key or seed must not be stored in wallet record.");
    }
  }
  if (wallet.metadata !== null && (typeof wallet.metadata !== "object" || Array.isArray(wallet.metadata))) {
    fail("WALLET_METADATA_INVALID", "Metadata must be object or null.");
  }
  return true;
}

// Atomic write: write to temp, fsync, rename. Keep .bak of previous.
export function atomicWrite(filePath, data) {
  if (typeof filePath !== "string" || filePath.length === 0) fail("WALLET_PATH_INVALID", "Invalid file path.");
  if (typeof data !== "string") fail("WALLET_DATA_INVALID", "Data must be a string.");
  const dir = dirname(filePath);
  const base = basename(filePath);
  const tmp = join(dir, `.${base}.tmp`);
  const bak = join(dir, `${base}.bak`);
  // backup previous
  if (existsSync(filePath)) {
    try { copyFileSync(filePath, bak); } catch { fail("WALLET_BACKUP_FAILED", "Failed to create backup."); }
  }
  try {
    writeFileSync(tmp, data, { mode: 0o600 });
    const fd = openSync(tmp, "r+");
    try { fsyncSync(fd); } finally { closeSync(fd); }
    // Windows can briefly lock the destination (EPERM/EBUSY). Retry without
    // removing the existing file, so the previous good file survives a failed
    // rename and atomicity is preserved.
    let lastRenameError;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        renameSync(tmp, filePath);
        lastRenameError = null;
        break;
      } catch (err) {
        lastRenameError = err;
        if (attempt < 4 && (err?.code === "EPERM" || err?.code === "EBUSY" || err?.code === "EACCES")) {
          const sab = new SharedArrayBuffer(4);
          Atomics.wait(new Int32Array(sab), 0, 0, (attempt + 1) * 10);
          continue;
        }
        break;
      }
    }
    if (lastRenameError) throw lastRenameError;
  } catch {
    try { unlinkSync(tmp); } catch { /* best effort */ }
    fail("WALLET_WRITE_FAILED", "Atomic write failed.");
  }
  return true;
}

export function readWalletFile(filePath) {
  if (typeof filePath !== "string" || filePath.length === 0) fail("WALLET_PATH_INVALID", "Invalid file path.");
  if (!existsSync(filePath)) fail("WALLET_NOT_FOUND", "Wallet file not found.");
  let raw;
  try { raw = readFileSync(filePath, "utf8"); } catch { fail("WALLET_READ_FAILED", "Failed to read wallet file."); }
  let parsed;
  try { parsed = JSON.parse(raw); } catch { fail("WALLET_CORRUPT", "Wallet file is corrupt (invalid JSON)."); }
  return parsed;
}

// Recovery: if main file corrupt/missing, restore from .bak.
export function recoverWallet(filePath) {
  if (typeof filePath !== "string" || filePath.length === 0) fail("WALLET_PATH_INVALID", "Invalid file path.");
  const bak = join(dirname(filePath), `${basename(filePath)}.bak`);
  if (!existsSync(filePath) && existsSync(bak)) {
    copyFileSync(bak, filePath);
    return { recovered: true, source: "backup" };
  }
  // try main
  if (existsSync(filePath)) {
    try {
      const parsed = readWalletFile(filePath);
      validateWalletInput(parsed);
      return { recovered: false, source: "main" };
    } catch {
      if (existsSync(bak)) {
        copyFileSync(bak, filePath);
        return { recovered: true, source: "backup" };
      }
      fail("WALLET_UNRECOVERABLE", "Wallet corrupt and no backup available.");
    }
  }
  if (existsSync(bak)) {
    copyFileSync(bak, filePath);
    return { recovered: true, source: "backup" };
  }
  fail("WALLET_NOT_FOUND", "No wallet or backup found.");
}

// Encryption at rest: AES-256-GCM with scrypt KDF.
export function encryptWallet(wallet, password) {
  validateWalletInput(wallet);
  if (typeof password !== "string" || password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
    fail("WALLET_PASSWORD_INVALID", "Password too short.");
  }
  const salt = randomBytes(SALT_LENGTH);
  const iv = randomBytes(IV_LENGTH);
  const key = scryptSync(password, salt, KEY_LENGTH, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const plaintext = JSON.stringify(wallet);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    version: WALLET_FORMAT_VERSION,
    kdf: "scrypt",
    cipher: "aes-256-gcm",
    salt: salt.toString("base64"),
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ct: ct.toString("base64"),
  };
}

// Decode base64 strictly: the input must be the canonical encoding of the
// decoded bytes. Node accepts non-canonical padding and trailing characters,
// which lets two different serialized blobs decode to the same salt/iv/tag/ct.
// Only canonical text is accepted so a blob has exactly one byte form.
function decodeCanonicalBase64(value, field) {
  if (typeof value !== "string" || value.length === 0) fail("WALLET_BLOB_INVALID", "Invalid base64.");
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) {
    fail("WALLET_BLOB_INVALID", "Non-canonical base64 in " + field + ".");
  }
  return bytes;
}

export function decryptWallet(blob, password) {
  if (!blob || typeof blob !== "object" || Array.isArray(blob)) fail("WALLET_BLOB_INVALID", "Invalid encrypted wallet.");
  if (blob.version !== WALLET_FORMAT_VERSION) fail("WALLET_VERSION_INVALID", "Unsupported wallet version.");
  if (blob.cipher !== "aes-256-gcm" || blob.kdf !== "scrypt") fail("WALLET_CIPHER_INVALID", "Unsupported cipher/kdf.");
  // B147: the shared policy applies when a password is created or changed. A wallet created before
  // the policy existed must still open, so decryption only rejects an empty or oversized password.
  if (typeof password !== "string" || password.length === 0 || password.length > MAX_PASSWORD_LENGTH) fail("WALLET_PASSWORD_INVALID", "Password too short.");
  let salt, iv, tag, ct;
  try {
    salt = decodeCanonicalBase64(blob.salt, "salt");
    iv = decodeCanonicalBase64(blob.iv, "iv");
    tag = decodeCanonicalBase64(blob.tag, "tag");
    ct = decodeCanonicalBase64(blob.ct, "ct");
  } catch { fail("WALLET_BLOB_INVALID", "Invalid base64."); }
  if (salt.length !== SALT_LENGTH || iv.length !== IV_LENGTH || tag.length !== TAG_LENGTH) {
    fail("WALLET_BLOB_INVALID", "Invalid salt/iv/tag length.");
  }
  const key = scryptSync(password, salt, KEY_LENGTH, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_LENGTH });
  decipher.setAuthTag(tag);
  let plaintext;
  try {
    plaintext = Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
  } catch {
    fail("WALLET_DECRYPT_FAILED", "Decryption failed (wrong password or tampered).");
  }
  let parsed;
  try { parsed = JSON.parse(plaintext); } catch { fail("WALLET_CORRUPT", "Decrypted wallet invalid JSON."); }
  validateWalletInput(parsed);
  return parsed;
}

// Adapter interface (provider-agnostic) for external wallets: capability negotiation + origin consent.
export class ExternalWalletAdapter {
  constructor({ origin, capabilities = [] } = {}) {
    if (typeof origin !== "string" || origin.length === 0) fail("WALLET_ADAPTER_ORIGIN_INVALID", "Origin required.");
    this.origin = origin;
    this.capabilities = new Set(capabilities);
    this.connected = false;
    this.revoked = false;
  }
  connect(consent = false) {
    if (this.revoked) fail("WALLET_ADAPTER_REVOKED", "Adapter revoked.");
    if (consent !== true) fail("WALLET_ADAPTER_CONSENT_REQUIRED", "Explicit consent required.");
    this.connected = true;
    return true;
  }
  disconnect() { this.connected = false; return true; }
  revoke() { this.connected = false; this.revoked = true; return true; }
  hasCapability(cap) { return this.capabilities.has(cap); }
  // External wallets sign explicit canonical payloads; adapter never receives seed/private key.
  requestSign(payload) {
    if (!this.connected) fail("WALLET_ADAPTER_NOT_CONNECTED", "Not connected.");
    if (this.revoked) fail("WALLET_ADAPTER_REVOKED", "Revoked.");
    if (!payload || typeof payload !== "object") fail("WALLET_ADAPTER_PAYLOAD_INVALID", "Invalid payload.");
    // require chain id + domain binding
    if (typeof payload.chainId !== "string") fail("WALLET_ADAPTER_CHAIN_INVALID", "chainId required.");
    if (typeof payload.domain !== "string") fail("WALLET_ADAPTER_DOMAIN_INVALID", "signing domain required.");
    return { requested: true, origin: this.origin };
  }
}
export function rekeyWallet(filePath, oldPassword, newPassword) {
  if (typeof filePath !== "string" || filePath.length === 0) fail("WALLET_PATH_INVALID", "Invalid file path.");
  if (typeof oldPassword !== "string" || oldPassword.length === 0 || oldPassword.length > MAX_PASSWORD_LENGTH) fail("WALLET_PASSWORD_INVALID", "Password too short.");
  if (typeof newPassword !== "string" || newPassword.length < MIN_PASSWORD_LENGTH || newPassword.length > MAX_PASSWORD_LENGTH) fail("WALLET_PASSWORD_INVALID", "Password too short.");
  if (oldPassword === newPassword) fail("WALLET_PASSWORD_INVALID", "New password must differ from old password.");

  const blob = readWalletFile(filePath);
  const wallet = decryptWallet(blob, oldPassword);
  const rekeyed = encryptWallet(wallet, newPassword);

  // Backup before replacement.
  const bak = join(dirname(filePath), `${basename(filePath)}.bak`);
  if (existsSync(filePath)) {
    try { copyFileSync(filePath, bak); } catch { fail("WALLET_BACKUP_FAILED", "Failed to create backup."); }
  }
  const tmp = join(dirname(filePath), `.${basename(filePath)}.tmp-${process.pid}`);
  let renamed = false;
  try {
    writeFileSync(tmp, JSON.stringify(rekeyed), { mode: 0o600 });
    const fd = openSync(tmp, "r+");
    try { fsyncSync(fd); } finally { closeSync(fd); }
    // Verify before replacement.
    const readBack = JSON.parse(readFileSync(tmp, "utf8"));
    decryptWallet(readBack, newPassword);
    renameSync(tmp, filePath);
    renamed = true;
    try { chmodSync(filePath, 0o600); } catch { /* best effort */ }
  } catch {
    if (!renamed) { try { unlinkSync(tmp); } catch { /* best effort */ } }
    fail("WALLET_WRITE_FAILED", "Atomic write failed.");
  }
  return rekeyed;
}
