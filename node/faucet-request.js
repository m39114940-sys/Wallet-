// Isolated verifier for signed Testnet faucet requests (SNN-FAUCET-v1).
// Specification: docs/faucet-referral-spec.md section 2.
// Reuses the address derivation from js/signing.js, so an address means the same thing everywhere.
// The ledger supplies the expected nonce and decides whether the address exists yet.
// Not imported by consensus, node, wallet, or network runtime code.
import { addressFromPublicKey, fromHex, PUBLIC_KEY_BYTES, SIGNATURE_BYTES } from "../js/signing.js";

export const FAUCET_REQUEST_DOMAIN = "SNN-FAUCET-v1";

const subtle = globalThis.crypto.subtle;

export function faucetRequestMessage({ networkId, address, nonce }) {
  if (typeof networkId !== "string" || networkId.length === 0) throw new Error("FAUCET_NETWORK_ID_REQUIRED");
  if (typeof address !== "string" || address.length === 0) throw new Error("FAUCET_ADDRESS_REQUIRED");
  if (!Number.isSafeInteger(nonce) || nonce < 0) throw new Error("FAUCET_NONCE_INVALID");
  // Separators must never appear inside a field, or two different requests could share one message.
  for (const field of [networkId, address]) {
    if (field.includes("|") || field.includes("\n")) throw new Error("FAUCET_FIELD_INVALID");
  }
  return new TextEncoder().encode([FAUCET_REQUEST_DOMAIN, networkId, address, String(nonce)].join("|"));
}

// Returns true only if the public key belongs to the address, the nonce is the expected one,
// and the Ed25519 signature covers exactly these fields on this network.
export async function verifyFaucetRequest({ networkId, address, nonce, expectedNonce, publicKey, signature }) {
  try {
    if (nonce !== expectedNonce) return false;
    const pub = fromHex(publicKey);
    const sig = fromHex(signature);
    if (pub.length !== PUBLIC_KEY_BYTES || sig.length !== SIGNATURE_BYTES) return false;
    if ((await addressFromPublicKey(pub)) !== address) return false;
    const key = await subtle.importKey("raw", pub, { name: "Ed25519" }, false, ["verify"]);
    return await subtle.verify("Ed25519", key, sig, faucetRequestMessage({ networkId, address, nonce }));
  } catch {
    return false;
  }
}
