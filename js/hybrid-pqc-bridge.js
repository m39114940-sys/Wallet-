import { createMlDsa65Provider } from "../chain/pqc/provider.js";

const provider = createMlDsa65Provider();

export const PQC_PUBLIC_KEY_BYTES = 1952;
export const PQC_SIGNATURE_BYTES = 3309;

function fromHex(hex) {
  if (typeof hex !== "string" || hex.length % 2 !== 0 || !/^[0-9a-f]*$/.test(hex)) {
    throw new Error("bad hex");
  }
  return Uint8Array.from(hex.match(/../g) ?? [], (pair) => parseInt(pair, 16));
}

function toHex(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function signPqc(secretKey, message) {
  const signature = provider.sign(secretKey, message);
  return toHex(signature);
}

export function verifyPqc(publicKeyHex, message, signatureHex) {
  try {
    return provider.verify(fromHex(publicKeyHex), message, fromHex(signatureHex));
  } catch {
    return false;
  }
}
