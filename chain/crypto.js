// Hashing and Ed25519 helpers shared by the chain, consensus and node code.

import { createHash } from "./pqc/hash-engine.js";
import { importSigningKey, fromHex } from "../js/signing.js";

const subtle = globalThis.crypto.subtle;
const encoder = new TextEncoder();

export const sha256Hex = (text) => createHash("sha256").update(text).digest("hex");

// Stable JSON: keys sorted, so the same data always produces the same bytes.
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export async function signText(privateKeyDerHex, text) {
  const key = await importSigningKey(fromHex(privateKeyDerHex));
  return Buffer.from(await subtle.sign("Ed25519", key, encoder.encode(text))).toString("hex");
}

export async function verifyText(publicKeyHex, text, signatureHex) {
  try {
    const key = await subtle.importKey("raw", fromHex(publicKeyHex), { name: "Ed25519" }, false, ["verify"]);
    return await subtle.verify("Ed25519", key, fromHex(signatureHex), encoder.encode(text));
  } catch {
    return false;
  }
}


// Validator signing boundary. Production signers may keep private material outside this process
// and expose only an async sign(message) operation. The legacy DER form remains supported for
// existing encrypted-keyfile deployments and tests.
export async function signValidatorMessage(signer, message, { timeoutMs = null } = {}) {
  if (signer === null || typeof signer !== "object" ||
      typeof signer.publicKey !== "string" || !/^[0-9a-f]{64}$/i.test(signer.publicKey)) {
    throw new Error("validator signer identity is invalid");
  }
  if (typeof message !== "string") throw new Error("validator signing message is invalid");
  let signature;
  if (typeof signer.sign === "function") {
    if (timeoutMs !== null && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1)) {
      throw new Error("validator signer timeout is invalid");
    }
    const controller = new AbortController();
    let timer;
    try {
      const signing = Promise.resolve().then(() => signer.sign(message, { signal: controller.signal }));
      if (timeoutMs === null) {
        signature = await signing;
      } else {
        const deadline = new Promise((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error("validator signer timed out"));
          }, timeoutMs);
        });
        signature = await Promise.race([signing, deadline]);
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  } else if (typeof signer.privateKeyDer === "string") {
    signature = await signText(signer.privateKeyDer, message);
  } else {
    throw new Error("validator signer is unavailable");
  }
  if (typeof signature !== "string" || !/^[0-9a-f]{128}$/i.test(signature) ||
      !(await verifyText(signer.publicKey, message, signature))) {
    throw new Error("validator signer returned an invalid signature or wrong key");
  }
  return signature;
}
