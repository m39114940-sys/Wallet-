// Ed25519 accounts and transfer signatures, built only on the Web Crypto API.
// Browsers without Ed25519 support fail closed: no account can be created or used on them.

const subtle = globalThis.crypto.subtle;
import { verifyPqc } from "./hybrid-pqc-bridge.js";
const PQC_PUBLIC_KEY_BYTES = 1952;
const PQC_SIGNATURE_BYTES = 3309;
const encoder = new TextEncoder();
const ADDRESS_DOMAIN = "SNN-ADDR-v2";
const TX_DOMAIN = "SNN-TX-v2";

export const PUBLIC_KEY_BYTES = 32;
export const PKCS8_PRIVATE_KEY_BYTES = 48; // Ed25519 PKCS#8 DER for a 32-byte seed
export const SIGNATURE_BYTES = 64;

export const toHex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

// Strict hex decoder: rejects odd length and any non-hex character.
export function fromHex(hex) {
  if (typeof hex !== "string" || hex.length % 2 !== 0 || !/^[0-9a-f]*$/.test(hex)) {
    throw new Error("قيمة hex غير صالحة.");
  }
  return Uint8Array.from(hex.match(/../g) ?? [], (pair) => parseInt(pair, 16));
}

export async function assertEd25519Support() {
  try {
    const pair = await subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
    if (!pair?.privateKey) throw new Error("no key");
  } catch {
    throw new Error("هذا المتصفح لا يدعم Ed25519، لذلك لا يمكن استخدام المحفظة فيه بأمان. جرّب متصفحاً أحدث.");
  }
}

export async function createAccount() {
  let privateKeyDer = null;
  try {
    const pair = await subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
    privateKeyDer = new Uint8Array(await subtle.exportKey("pkcs8", pair.privateKey));
    const publicKey = new Uint8Array(await subtle.exportKey("raw", pair.publicKey));
    const address = await addressFromPublicKey(publicKey);
    const account = { privateKeyDer, publicKey, address };
    privateKeyDer = null; // ownership passes to the caller on success
    return account;
  } finally {
    if (privateKeyDer !== null) privateKeyDer.fill(0);
  }
}

export async function addressFromPublicKey(publicKey) {
  if (!(publicKey instanceof Uint8Array) || publicKey.length !== PUBLIC_KEY_BYTES) {
    throw new Error("مفتاح عام غير صالح.");
  }
  const domain = encoder.encode(ADDRESS_DOMAIN);
  const input = new Uint8Array(domain.length + publicKey.length);
  input.set(domain, 0);
  input.set(publicKey, domain.length);
  const digest = new Uint8Array(await subtle.digest("SHA-256", input));
  return `snn1${toHex(digest).slice(0, 40)}`;
}

// Imports the decrypted PKCS#8 bytes as a non-extractable signing key.
export async function importSigningKey(privateKeyDer) {
  if (!(privateKeyDer instanceof Uint8Array) || privateKeyDer.length !== PKCS8_PRIVATE_KEY_BYTES) {
    throw new Error("حجم المفتاح الخاص غير صالح.");
  }
  return subtle.importKey("pkcs8", privateKeyDer, { name: "Ed25519" }, false, ["sign"]);
}

// Confirms that a signing key matches the public key stored with the wallet.
export async function keyMatchesPublicKey(signingKey, publicKey) {
  const probe = encoder.encode("SNN-KEY-CHECK");
  const signature = new Uint8Array(await subtle.sign("Ed25519", signingKey, probe));
  const verifyKey = await subtle.importKey("raw", publicKey, { name: "Ed25519" }, false, ["verify"]);
  return subtle.verify("Ed25519", verifyKey, signature, probe);
}

// Every field the signature covers. Amounts are integer micro-SNN strings, never decimals.
export function transferMessage({ chainId, from, to, units, nonce }) {
  if (typeof chainId !== "string" || chainId.length === 0) throw new Error("معرّف الشبكة مطلوب لتوقيع التحويل.");
  return encoder.encode([TX_DOMAIN, chainId, from, to, String(units), String(nonce)].join("|"));
}

export async function signTransfer(signingKey, fields) {
  return toHex(new Uint8Array(await subtle.sign("Ed25519", signingKey, transferMessage(fields))));
}

// Checks that the public key belongs to the claimed sender, then that the signature matches the exact fields.
export async function verifyTransferSignature({ chainId, from, to, units, nonce, publicKey, signature, pqcPublicKey, pqcSignature, enabled }) {
  let pub;
  let sig;
  try {
    pub = fromHex(publicKey);
    sig = fromHex(signature);
  } catch {
    return { ok: false, code: "BAD_SIGNATURE", message: "صيغة التوقيع أو المفتاح العام غير صالحة." };
  }
  if (pub.length !== PUBLIC_KEY_BYTES || sig.length !== SIGNATURE_BYTES) {
    return { ok: false, code: "BAD_SIGNATURE", message: "طول التوقيع أو المفتاح العام غير صحيح." };
  }
  if ((await addressFromPublicKey(pub)) !== from) {
    return { ok: false, code: "UNAUTHORIZED", message: "المفتاح العام لا يطابق عنوان المرسل." };
  }
  const key = await subtle.importKey("raw", pub, { name: "Ed25519" }, false, ["verify"]);
  const valid = await subtle.verify("Ed25519", key, sig, transferMessage({ chainId, from, to, units, nonce }));
  if (!valid) return { ok: false, code: "BAD_SIGNATURE", message: "التوقيع لا يطابق بيانات التحويل." };
  const flagEnabled = enabled === true || (typeof process !== "undefined" && process.env && process.env.SNN_HYBRID_SIGNATURES === "1");
  if (flagEnabled) {
    let pqcPub, pqcSig;
    try { pqcPub = fromHex(pqcPublicKey); pqcSig = fromHex(pqcSignature); } catch {
      return { ok: false, code: "PQC_SIGNATURE_REQUIRED", message: "توقيع PQC مطلوب." };
    }
    if (pqcPub.length !== PQC_PUBLIC_KEY_BYTES || pqcSig.length !== PQC_SIGNATURE_BYTES) {
      return { ok: false, code: "PQC_SIGNATURE_REQUIRED", message: "توقيع PQC مطلوب." };
    }
    const msg = transferMessage({ chainId, from, to, units, nonce });
    if (!verifyPqc(pqcPublicKey, msg, pqcSignature)) {
      return { ok: false, code: "BAD_PQC_SIGNATURE", message: "توقيع PQC غير صحيح." };
    }
  }
  return { ok: true };
}
