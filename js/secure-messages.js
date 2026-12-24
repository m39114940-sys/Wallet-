// Pure helpers for the "encrypted messages" screen.
// Respects session lock: no read/decrypt while locked.

import { seal as sealEnvelope, open as openEnvelope, envelopeToBase64, envelopeFromBase64 } from "../node/hybrid-encryption-envelope.js";

export function isSessionLocked(session) {
  if (!session) return true;
  if (session.locked === true) return true;
  if (!session.signingKey) return true;
  return false;
}

export function generateMessagingKeys() {
  // Delegated to caller; placeholder returns null. Use keystore-derived keys in app.
  return null;
}

export function encryptText({ session, recipientKeys, text, chainId } = {}) {
  if (isSessionLocked(session)) {
    const e = new Error("SESSION_LOCKED");
    e.code = "SESSION_LOCKED";
    throw e;
  }
  if (typeof text !== "string") {
    const e = new Error("INVALID_PLAINTEXT");
    e.code = "INVALID_PLAINTEXT";
    throw e;
  }
  const plaintext = new TextEncoder().encode(text);
  return sealEnvelope(recipientKeys, plaintext, chainId != null ? { chainId } : undefined);
}

export function decryptText({ session, recipientSecret, envelope, chainId } = {}) {
  if (isSessionLocked(session)) {
    const e = new Error("SESSION_LOCKED");
    e.code = "SESSION_LOCKED";
    throw e;
  }
  const opened = openEnvelope(
    recipientSecret,
    envelope,
    chainId != null ? { chainId } : undefined,
  );
  return new TextDecoder().decode(opened);
}

export function copyEnvelopeBase64(envelope) {
  return envelopeToBase64(envelope);
}

export function loadEnvelopeBase64(str) {
  return envelopeFromBase64(str);
}

export { isSessionLocked as isLocked };
