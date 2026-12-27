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

function toBytes(message) {
  if (message instanceof Uint8Array) return message;
  if (typeof Buffer !== "undefined" && Buffer.isBuffer(message)) return new Uint8Array(message);
  if (typeof message === "string") return new TextEncoder().encode(message);
  if (ArrayBuffer.isView(message)) return new Uint8Array(message.buffer, message.byteOffset, message.byteLength);
  throw new Error("message must be bytes or string");
}
export function signPqc(secretKey, message) {
  const signature = provider.sign(secretKey, toBytes(message));
  return toHex(signature);
}

export const HYBRID_VOTE_DOMAIN = "snn-vote-hybrid-v1";
export const HYBRID_VOTE_VERSION = 1;
export function hybridVoteMessageBytes(voteMessageText) {
  return new TextEncoder().encode(`${HYBRID_VOTE_DOMAIN}\x00v${HYBRID_VOTE_VERSION}\x00${voteMessageText}`);
}
export function verifyPqc(publicKeyHex, message, signatureHex) {
  try {
    return provider.verify(fromHex(publicKeyHex), toBytes(message), fromHex(signatureHex));
  } catch {
    return false;
  }
}
