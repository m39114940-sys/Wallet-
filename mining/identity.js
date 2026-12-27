// Open mining identity for SmartNode Network (SNN).
//
// A miner is identified solely by an Ed25519 key pair. There is no central
// registration server: the miner address is derived from the public key, and
// shares are signed with the private key. The private key never leaves the
// holder's device.
import { createHash } from "node:crypto";

const subtle = globalThis.crypto?.subtle;
const encoder = new TextEncoder();

const MINER_DOMAIN = "SNN-MINER-v1";

function hex(bytes) { return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join(""); }
function fromHex(h) { return Uint8Array.from(h.match(/../g) ?? [], (p) => parseInt(p, 16)); }

function sha256HexText(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export const MINER_ID_BYTES = 32;

export async function generateMinerKey() {
  if (!subtle) throw new Error("Web Crypto Ed25519 unavailable");
  const pair = await subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const privateKeyDer = new Uint8Array(await subtle.exportKey("pkcs8", pair.privateKey));
  const publicKey = new Uint8Array(await subtle.exportKey("raw", pair.publicKey));
  const minerId = sha256HexText(MINER_DOMAIN + ":" + hex(publicKey));
  const address = "snnminer1" + minerId.slice(0, 40);
  // Hybrid key material (required by hardened /submit-share).
  const { generateHybridKeyPair } = await import("../chain/pqc/hybrid-signature.js");
  const hybrid = generateHybridKeyPair({ enabled: true });
  const identity = {
    privateKeyDer, publicKey, minerId, address, key: pair.privateKey,
    hybrid,
    mlDsaSecretKey: hybrid.mldsa65.secretKey,
    mlDsaPublicKey: hybrid.mldsa65.publicKey,
  };
  return identity;
}

export function minerIdFromPublicKey(publicKey) {
  const pk = publicKey instanceof Uint8Array ? publicKey : fromHex(String(publicKey));
  return sha256HexText(MINER_DOMAIN + ":" + hex(pk));
}

export function addressFromMinerPublicKey(publicKey) {
  return "snnminer1" + minerIdFromPublicKey(publicKey).slice(0, 40);
}

export async function importMinerKey(privateKeyDer) {
  if (!subtle) throw new Error("Web Crypto Ed25519 unavailable");
  let der;
  if (typeof privateKeyDer === "string") {
    der = fromHex(privateKeyDer);
  } else {
    der = privateKeyDer instanceof Uint8Array ? privateKeyDer : new Uint8Array(privateKeyDer);
  }
  if (der.length !== 48) throw new Error("invalid private key length");
  const key = await subtle.importKey("pkcs8", der, { name: "Ed25519" }, false, ["sign"]);
  // derive public key by signing a probe? Instead export not possible for non-extractable.
  // We store der and recompute public key via node crypto is not available in pure web.
  // Return identity with publicKey unknown; caller may pass publicKey.
  return { privateKeyDer: der, publicKey: null, minerId: null, address: null, key };
}

export async function loadMinerIdentity({ privateKeyDerHex, publicKeyHex, minerId } = {}) {
  if (!subtle) throw new Error("Web Crypto Ed25519 unavailable");
  const der = fromHex(privateKeyDerHex);
  if (der.length !== 48) throw new Error("invalid private key length");
  const key = await subtle.importKey("pkcs8", der, { name: "Ed25519" }, false, ["sign"]);
  let pk = null;
  if (publicKeyHex) pk = fromHex(publicKeyHex);
  const id = minerId ?? (pk ? minerIdFromPublicKey(pk) : null);
  const address = pk ? ("snnminer1" + (id ?? "").slice(0, 40)) : null;
  return { privateKeyDer: der, publicKey: pk, minerId: id, address, key };
}

export async function signBytes(identity, data) {
  if (!identity?.key && !identity?.privateKey) {
    // import from der
    let der = identity?.privateKeyDer;
    if (!der && identity?.privateKeyDerHex) der = fromHex(identity.privateKeyDerHex);
    if (!der) throw new Error("missing private key");
    identity.key = await subtle.importKey("pkcs8", der, { name: "Ed25519" }, false, ["sign"]);
  }
  const key = identity.key ?? identity.privateKey;
  const buf = data instanceof Uint8Array ? data : new TextEncoder().encode(String(data));
  const sig = new Uint8Array(await subtle.sign("Ed25519", key, buf));
  return hex(sig);
}

export async function verifyBytes(publicKey, data, signatureHex) {
  if (!subtle) return false;
  try {
    const pk = publicKey instanceof Uint8Array ? publicKey : fromHex(String(publicKey));
    const key = await subtle.importKey("raw", pk, { name: "Ed25519" }, false, ["verify"]);
    const buf = data instanceof Uint8Array ? data : new TextEncoder().encode(String(data));
    return await subtle.verify("Ed25519", key, fromHex(signatureHex), buf);
  } catch {
    return false;
  }
}

export function exportIdentity(identity) {
  return {
    privateKeyDerHex: hex(identity.privateKeyDer),
    publicKeyHex: identity.publicKey ? hex(identity.publicKey) : null,
    minerId: identity.minerId,
    address: identity.address,
  };
}

// Share signing helpers
export function canonicalSharePayload(share) {
  return JSON.stringify({ jobId: share.jobId, nonce: share.nonce, hash: share.hash, minerId: share.minerId ?? null });
}

export function canonicalHybridShareMessage(share, peerId = null) {
  const miner = peerId ?? share.minerId ?? "";
  const hash = String(share.hash ?? "").toLowerCase();
  return `${share.chainId}:${share.height}:${share.jobId}:${share.parentHash}:${share.nonce}:${hash}:${miner}`;
}

export async function signShare(identity, share) {
  // Hybrid mode when ML-DSA key material is present (required by hardened /submit-share).
  if (identity?.hybrid) {
    const { signHybrid } = await import("../chain/pqc/hybrid-signature.js");
    const hybrid = identity.hybrid;
    const minerId = identity.minerId ?? minerIdFromPublicKey(hybrid.ed25519.publicKey);
    const msg = canonicalHybridShareMessage({ ...share, minerId }, minerId);
    const env = signHybrid(hybrid, new TextEncoder().encode(msg), { enabled: true });
    return {
      ...share,
      minerId,
      publicKey: hex(hybrid.ed25519.publicKey),
      mlPublicKey: hex(hybrid.mldsa65.publicKey),
      signature: Buffer.isBuffer(env) ? env.toString("hex") : hex(env),
      signatureScheme: "ed25519+mldsa65",
    };
  }
  // Legacy Ed25519-only fallback (not accepted by hardened /submit-share).
  const payload = canonicalSharePayload(share);
  const sig = await signBytes(identity, new TextEncoder().encode(payload));
  return { ...share, signature: sig, minerId: identity.minerId, publicKey: identity.publicKey ? hex(identity.publicKey) : null };
}

export async function verifyShare(share, publicKey) {
  if (!share?.signature) return false;
  const payload = canonicalSharePayload(share);
  return verifyBytes(publicKey, new TextEncoder().encode(payload), share.signature);
}

// Aliases
export const generateIdentity = generateMinerKey;
export const createMinerIdentity = generateMinerKey;
export const loadIdentity = loadMinerIdentity;
export const sign = signBytes;
export const verify = verifyBytes;

// Class wrapper
export class MinerIdentity {
  constructor(identity) { Object.assign(this, identity); }
  static async generate() { return new MinerIdentity(await generateMinerKey()); }
  static async fromHex(privateKeyDerHex, publicKeyHex) { return new MinerIdentity(await loadMinerIdentity({ privateKeyDerHex, publicKeyHex })); }
  get id() { return this.minerId; }
  async sign(data) { return signBytes(this, data); }
  async signShare(share) { return signShare(this, share); }
  export() { return exportIdentity(this); }
}
export default { generateMinerKey, loadMinerIdentity, signBytes, verifyBytes, MinerIdentity };
