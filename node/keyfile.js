// Validator key files. The consensus signing key and the TLS private key are encrypted with
// AES-256-GCM under a key derived from a passphrase with PBKDF2-SHA256. The public key and the TLS
// certificate stay readable; they are bound to the ciphertext as associated data, so changing them
// makes decryption fail. Runtime uses only node:crypto.

import { createCipheriv, createDecipheriv, pbkdf2Sync, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, copyFileSync, existsSync, renameSync, unlinkSync, chmodSync, fsyncSync, openSync, closeSync } from "node:fs";
import { dirname, join, basename } from "node:path";
import { ChainError } from "../chain/core.js";
import { MIN_PASSPHRASE_LENGTH, MAX_PASSPHRASE_LENGTH } from "../js/passphrase-policy.js";

export const KEYFILE_FORMAT = "snn-validator-key";
export const KEYFILE_VERSION = 1;
export const DEFAULT_KEYFILE_ITERATIONS = 600_000;
const MIN_ITERATIONS = 100_000;
const MAX_ITERATIONS = 1_000_000; // a crafted file must not be able to exhaust a machine's CPU
export { MIN_PASSPHRASE_LENGTH, MAX_PASSPHRASE_LENGTH } from "../js/passphrase-policy.js";

export const isEncryptedKeyfile = (obj) => obj?.format === KEYFILE_FORMAT;

const aad = (publicKey, cert) => Buffer.from(`${KEYFILE_FORMAT}|${publicKey}|${cert}`, "utf8");

function deriveKey(passphrase, salt, iterations) {
  return pbkdf2Sync(Buffer.from(passphrase, "utf8"), salt, iterations, 32, "sha256");
}

function checkIterations(iterations) {
  if (!Number.isInteger(iterations) || iterations < MIN_ITERATIONS || iterations > MAX_ITERATIONS) {
    throw new ChainError("BAD_KEYFILE", "عدد تكرارات KDF خارج الحدود المسموحة.");
  }
}

// B147: two rules, one source of truth. A passphrase that is being created or changed must meet
// the shared policy; a passphrase that opens an existing file must keep working even if it was
// created before the policy existed, so it only has to be non-empty and bounded.
function checkPassphrase(passphrase) {
  if (typeof passphrase !== "string" || passphrase.length === 0 || passphrase.length > MAX_PASSPHRASE_LENGTH) {
    throw new ChainError("BAD_PASSPHRASE", "كلمة مرور مفتاح المدقق غير صالحة.");
  }
}

function checkNewPassphrase(passphrase) {
  if (typeof passphrase !== "string" || passphrase.length < MIN_PASSPHRASE_LENGTH || passphrase.length > MAX_PASSPHRASE_LENGTH) {
    throw new ChainError("BAD_PASSPHRASE", "كلمة مرور مفتاح المدقق غير صالحة.");
  }
}

const HEX = /^[0-9a-f]+$/i;
const badKeyfile = () => new ChainError("BAD_KEYFILE", "ملف مفتاح المدقق لا يطابق الصيغة.");

function validateSealedParts(kdf, cipher) {
  if (
    kdf?.name !== "PBKDF2" ||
    kdf?.hash !== "SHA-256" ||
    !Number.isInteger(kdf.iterations) ||
    kdf.iterations < MIN_ITERATIONS ||
    kdf.iterations > MAX_ITERATIONS ||
    typeof kdf.salt !== "string" ||
    !/^[0-9a-f]{32}$/i.test(kdf.salt)
  ) throw badKeyfile();

  if (
    cipher?.name !== "AES-256-GCM" ||
    typeof cipher.iv !== "string" ||
    !/^[0-9a-f]{24}$/i.test(cipher.iv) ||
    typeof cipher.tag !== "string" ||
    !/^[0-9a-f]{32}$/i.test(cipher.tag) ||
    typeof cipher.data !== "string" ||
    cipher.data.length > 131_072 ||
    cipher.data.length % 2 !== 0 ||
    (cipher.data.length > 0 && !HEX.test(cipher.data))
  ) throw badKeyfile();
}

// plain: { publicKey, privateKeyDer, tls: { key, cert } }. Returns the file object to write.
export function encryptKeyfile(plain, passphrase, iterations = DEFAULT_KEYFILE_ITERATIONS) {
  checkNewPassphrase(passphrase);
  checkIterations(iterations);
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = deriveKey(passphrase, salt, iterations);
  const secret = Buffer.from(JSON.stringify({ privateKeyDer: plain.privateKeyDer, tlsKey: plain.tls.key }), "utf8");
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad(plain.publicKey, plain.tls.cert));
  const data = Buffer.concat([cipher.update(secret), cipher.final()]);
  return {
    format: KEYFILE_FORMAT,
    version: KEYFILE_VERSION,
    publicKey: plain.publicKey,
    tls: { cert: plain.tls.cert },
    kdf: { name: "PBKDF2", hash: "SHA-256", iterations, salt: salt.toString("hex") },
    cipher: { name: "AES-256-GCM", iv: iv.toString("hex"), data: data.toString("hex"), tag: cipher.getAuthTag().toString("hex") },
  };
}

// Returns { publicKey, privateKeyDer, tls: { key, cert } }. Throws one generic error for a wrong
// passphrase and for a tampered file alike.
export function decryptKeyfile(file, passphrase) {
  checkPassphrase(passphrase);
  if (file?.format !== KEYFILE_FORMAT || file?.version !== KEYFILE_VERSION ||
      typeof file.publicKey !== "string" || !/^[0-9a-f]{64}$/i.test(file.publicKey) ||
      typeof file.tls?.cert !== "string") throw badKeyfile();
  const { kdf, cipher } = file;
  validateSealedParts(kdf, cipher);
  const key = deriveKey(passphrase, Buffer.from(kdf.salt, "hex"), kdf.iterations);
  let secret;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(cipher.iv, "hex"), { authTagLength: 16 });
    decipher.setAAD(aad(file.publicKey, file.tls.cert));
    decipher.setAuthTag(Buffer.from(cipher.tag, "hex"));
    secret = JSON.parse(Buffer.concat([decipher.update(Buffer.from(cipher.data, "hex")), decipher.final()]).toString("utf8"));
  } catch {
    throw new ChainError("BAD_PASSPHRASE", "كلمة المرور غير صحيحة أو ملف المفتاح تالف.");
  }
  return {
    publicKey: file.publicKey,
    privateKeyDer: secret.privateKeyDer,
    tls: { key: secret.tlsKey, cert: file.tls.cert },
  };
}

// Accepts an encrypted or a plaintext key file. Encrypted files need the passphrase.
export function openValidatorKey(file, passphrase) {
  if (isEncryptedKeyfile(file)) return decryptKeyfile(file, passphrase);
  return file;
}

// Seals an arbitrary secret string with the same scheme as validator files. The label is bound as
// associated data, so a sealed secret cannot be moved into a file with a different label.
export function sealSecret(secret, label, passphrase, iterations = DEFAULT_KEYFILE_ITERATIONS) {
  checkPassphrase(passphrase);
  checkIterations(iterations);
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = deriveKey(passphrase, salt, iterations);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(label, "utf8"));
  const data = Buffer.concat([cipher.update(Buffer.from(secret, "utf8")), cipher.final()]);
  return {
    kdf: { name: "PBKDF2", hash: "SHA-256", iterations, salt: salt.toString("hex") },
    cipher: { name: "AES-256-GCM", iv: iv.toString("hex"), data: data.toString("hex"), tag: cipher.getAuthTag().toString("hex") },
  };
}

export function openSecret(sealed, label, passphrase) {
  checkPassphrase(passphrase);
  const { kdf, cipher } = sealed ?? {};
  validateSealedParts(kdf, cipher);
  try {
    const key = deriveKey(passphrase, Buffer.from(kdf.salt, "hex"), kdf.iterations);
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(cipher.iv, "hex"), { authTagLength: 16 });
    decipher.setAAD(Buffer.from(label, "utf8"));
    decipher.setAuthTag(Buffer.from(cipher.tag, "hex"));
    return Buffer.concat([decipher.update(Buffer.from(cipher.data, "hex")), decipher.final()]).toString("utf8");
  } catch {
    throw new ChainError("BAD_PASSPHRASE", "كلمة المرور غير صحيحة أو السر تالف.");
  }
}

export function rekeyKeyfile(file, oldPass, newPass, iterations = DEFAULT_KEYFILE_ITERATIONS) {
  checkPassphrase(oldPass);
  checkNewPassphrase(newPass);
  if (oldPass === newPass) throw new ChainError("BAD_PASSPHRASE", "كلمة المرور الجديدة يجب أن تختلف عن القديمة.");
  checkIterations(iterations);

  const isPath = typeof file === "string" && file.length > 0;
  let original;
  let originalText = null;
  if (isPath) {
    try { originalText = readFileSync(file, "utf8"); } catch {
      throw new ChainError("BAD_KEYFILE", "تعذر قراءة ملف المفتاح.");
    }
    try { original = JSON.parse(originalText); } catch {
      throw new ChainError("BAD_KEYFILE", "ملف المفتاح ليس JSON صالحاً.");
    }
  } else {
    original = file;
  }

  const plain = decryptKeyfile(original, oldPass);
  const rekeyed = encryptKeyfile(plain, newPass, iterations);

  if (!isPath) return rekeyed;

  // Backup previous file.
  try { if (existsSync(file)) copyFileSync(file, file + ".bak"); } catch {
    throw new ChainError("BAD_KEYFILE", "تعذر إنشاء نسخة احتياطية.");
  }

  const tmp = join(dirname(file), `.${basename(file)}.tmp-${process.pid}`);
  let renamed = false;
  try {
    writeFileSync(tmp, JSON.stringify(rekeyed), { mode: 0o600 });
    const fd = openSync(tmp, "r+");
    try { fsyncSync(fd); } finally { closeSync(fd); }
    // Verify before replacement.
    const readBackText = readFileSync(tmp, "utf8");
    const readBack = JSON.parse(readBackText);
    if (readBack.publicKey !== original.publicKey) throw new ChainError("BAD_KEYFILE", "فشل التحقق من المفتاح العام.");
    decryptKeyfile(readBack, newPass);
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
    renamed = true;
    try { chmodSync(file, 0o600); } catch { /* best effort */ }
  } catch (error) {
    if (!renamed) { try { unlinkSync(tmp); } catch { /* best effort */ } }
    throw error instanceof ChainError ? error : new ChainError("BAD_KEYFILE", "فشل تبديل كلمة مرور المفتاح.");
  }
  return rekeyed;
}

export function rekeySealedSecret(sealed, label, oldPass, newPass, iterations = DEFAULT_KEYFILE_ITERATIONS) {
  checkPassphrase(oldPass);
  checkNewPassphrase(newPass);
  if (oldPass === newPass) throw new ChainError("BAD_PASSPHRASE", "كلمة المرور الجديدة يجب أن تختلف عن القديمة.");
  checkIterations(iterations);

  const isPath = typeof sealed === "string" && sealed.length > 0;
  let original;
  if (isPath) {
    try { original = JSON.parse(readFileSync(sealed, "utf8")); } catch {
      throw new ChainError("BAD_PASSPHRASE", "تعذر قراءة السر المشفّر.");
    }
  } else {
    original = sealed;
  }

  const secret = openSecret(original, label, oldPass);
  const rekeyed = sealSecret(secret, label, newPass, iterations);

  if (isPath) {
    try { if (existsSync(sealed)) copyFileSync(sealed, sealed + ".bak"); } catch {
      throw new ChainError("BAD_PASSPHRASE", "تعذر إنشاء نسخة احتياطية.");
    }
    const tmp = sealed + `.tmp-${process.pid}`;
    let renamed = false;
    try {
      writeFileSync(tmp, JSON.stringify(rekeyed), { mode: 0o600 });
      const fd = openSync(tmp, "r+");
      try { fsyncSync(fd); } finally { closeSync(fd); }
      const readBack = JSON.parse(readFileSync(tmp, "utf8"));
      openSecret(readBack, label, newPass);
      chmodSync(tmp, 0o600);
      renameSync(tmp, sealed);
      renamed = true;
      try { chmodSync(sealed, 0o600); } catch { /* best effort */ }
    } catch (error) {
      if (!renamed) { try { unlinkSync(tmp); } catch { /* best effort */ } }
      throw error instanceof ChainError ? error : new ChainError("BAD_PASSPHRASE", "فشل تبديل كلمة مرور السر.");
    }
  }
  return rekeyed;
}
