// Node-to-node hybrid-encrypted message channel built on the X25519 + ML-KEM-768 envelope.
import {
  seal, open, HYBRID_ENVELOPE_VERSION, HYBRID_ALGORITHM_SUITE,
  envelopeToBase64, envelopeFromBase64,
} from "./hybrid-encryption-envelope.js";

export const HYBRID_CHANNEL_VERSION = 1;
export const HYBRID_CHANNEL_SUITE = HYBRID_ALGORITHM_SUITE;

export class HybridChannelError extends Error {
  constructor(code, message) { super(message); this.name = "HybridChannelError"; this.code = code; }
}

export function sealChannelMessage(recipientKeys, plaintext, aad = {}) {
  const env = seal(recipientKeys, plaintext, { ...aad, suite: HYBRID_CHANNEL_SUITE });
  if (env.v !== HYBRID_ENVELOPE_VERSION) throw new HybridChannelError("HYBRID_CHANNEL_VERSION_MISMATCH", "envelope version mismatch");
  return { suite: HYBRID_CHANNEL_SUITE, version: HYBRID_CHANNEL_VERSION, envelopeB64: envelopeToBase64(env) };
}

export function openChannelMessage(recipientSecret, packet, aad = {}) {
  if (!packet || typeof packet !== "object") throw new HybridChannelError("HYBRID_CHANNEL_BAD_PACKET", "bad packet");
  if (packet.suite !== HYBRID_CHANNEL_SUITE) throw new HybridChannelError("HYBRID_CHANNEL_SUITE_MISMATCH", "algorithm suite mismatch");
  if (packet.version !== HYBRID_CHANNEL_VERSION) throw new HybridChannelError("HYBRID_CHANNEL_VERSION_MISMATCH", "channel version mismatch");
  const env = envelopeFromBase64(packet.envelopeB64);
  return open(recipientSecret, env, { ...aad, suite: HYBRID_CHANNEL_SUITE });
}

export function channelPacketToBase64(packet) { return Buffer.from(JSON.stringify(packet)).toString("base64"); }
export function channelPacketFromBase64(str) { return JSON.parse(Buffer.from(str, "base64").toString("utf8")); }
