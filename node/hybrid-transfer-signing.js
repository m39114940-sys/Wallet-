// Node-side helper for hybrid transfer signing (ML-DSA-65).
import { createMlDsa65Provider } from "../chain/pqc/mldsa65.js";
import { fromHex, toHex } from "../js/signing.js";

const provider = createMlDsa65Provider();
export function signTransferPqc(secretKey, message) {
  const sig = provider.sign(secretKey, message);
  return toHex(sig);
}
export function verifyTransferPqc(publicKeyHex, message, signatureHex) {
  try {
    return provider.verify(fromHex(publicKeyHex), message, fromHex(signatureHex));
  } catch {
    return false;
  }
}
EOF