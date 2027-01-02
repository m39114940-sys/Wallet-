// Seals the testnet ledger kept in localStorage with AES-256-GCM. The key is derived from the wallet
// passphrase with PBKDF2-SHA256, using a salt that combines a fixed label with the keystore salt, so it
// never equals the keystore wrapping key. The key is non-extractable and lives only in the session.
// The chain id and wallet address are bound as associated data, so a sealed ledger cannot be moved
// between chains or wallets. Editing the stored ledger without the passphrase makes decryption fail.

import { fromHex, toHex } from "./signing.js";
import { MAX_PASSPHRASE_LENGTH } from "./passphrase-policy.js";

const subtle = globalThis.crypto.subtle;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const SEALED_LEDGER_FORMAT = "snn-ledger-sealed";
export const SEALED_LEDGER_VERSION = 1;
const LABEL = "snn-ledger-v1";
const MIN_ITERATIONS = 100_000;
const MAX_ITERATIONS = 1_000_000; // same bound as the keystore, so a crafted file cannot exhaust a phone's CPU
const MAX_CIPHER_HEX_LENGTH = 16 * 1024 * 1024; // 8 MiB of ciphertext, well above the testnet ledger size
const IV_HEX = /^[0-9a-f]{24}$/; // 12 bytes
const HEX_EVEN = /^[0-9a-f]*$/;

const tamperedError = () => new Error("سجل المحفظة تالف أو تم تعديله، أو كلمة المرور غير صحيحة.");

const sameKeys = (obj, expected) => Object.keys(obj).sort().join() === [...expected].sort().join();

const concatBytes = (a, b) => {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
};

// B147: the shared passphrase policy applies when a passphrase is created or changed. Opening an
// existing sealed ledger must keep working for wallets created before the policy existed, so
// decryption only rejects an empty passphrase.
export async function deriveLedgerKey(passphrase, keystoreSaltHex, iterations) {
  if (typeof passphrase !== "string" || passphrase.length === 0 || passphrase.length > MAX_PASSPHRASE_LENGTH) throw new Error("كلمة المرور مطلوبة.");
  if (!Number.isInteger(iterations) || iterations < MIN_ITERATIONS || iterations > MAX_ITERATIONS) {
    throw new Error("عدد تكرارات KDF غير صالح.");
  }
  const salt = concatBytes(encoder.encode(LABEL), fromHex(keystoreSaltHex));
  const base = await subtle.importKey("raw", encoder.encode(passphrase), "PBKDF2", false, ["deriveKey"]);
  return subtle.deriveKey(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

const associatedData = ({ chainId, address }) => encoder.encode(`${LABEL}|${chainId}|${address}`);

// Encrypts the ledger snapshot JSON under a fresh random IV and returns the envelope to store.
export async function sealLedgerSnapshot(key, snapshotJson, binding) {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const data = new Uint8Array(
    await subtle.encrypt({ name: "AES-GCM", iv, additionalData: associatedData(binding) }, key, encoder.encode(snapshotJson)),
  );
  return {
    format: SEALED_LEDGER_FORMAT,
    version: SEALED_LEDGER_VERSION,
    cipher: { name: "AES-256-GCM", iv: toHex(iv), data: toHex(data) },
  };
}

// Strict envelope check, then authenticated decryption. Returns the snapshot JSON text.
export async function openLedgerEnvelope(key, envelope, binding) {
  if (
    envelope === null ||
    typeof envelope !== "object" ||
    Array.isArray(envelope) ||
    !sameKeys(envelope, ["cipher", "format", "version"]) ||
    envelope.format !== SEALED_LEDGER_FORMAT ||
    envelope.version !== SEALED_LEDGER_VERSION ||
    envelope.cipher === null ||
    typeof envelope.cipher !== "object" ||
    !sameKeys(envelope.cipher, ["data", "iv", "name"]) ||
    envelope.cipher.name !== "AES-256-GCM" ||
    typeof envelope.cipher.iv !== "string" ||
    !IV_HEX.test(envelope.cipher.iv) ||
    typeof envelope.cipher.data !== "string" ||
    envelope.cipher.data.length % 2 !== 0 ||
    envelope.cipher.data.length > MAX_CIPHER_HEX_LENGTH ||
    !HEX_EVEN.test(envelope.cipher.data)
  ) {
    throw tamperedError();
  }
  let plain;
  try {
    plain = await subtle.decrypt(
      { name: "AES-GCM", iv: fromHex(envelope.cipher.iv), additionalData: associatedData(binding) },
      key,
      fromHex(envelope.cipher.data),
    );
  } catch {
    throw tamperedError();
  }
  return decoder.decode(plain);
}
