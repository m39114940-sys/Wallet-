// Symmetric-key ratchet for per-message forward secrecy between two parties.
//
// Each message uses a fresh key derived from a chain key. The chain key then advances one step in one
// direction, and the previous chain key is no longer kept. A later compromise of the current state therefore
// cannot decrypt messages already sent or received.
//
// Scope and limits, stated plainly:
// - This is the symmetric part only. It does not heal after a compromise: a leaked chain key exposes every
//   message from that point on until a new root is agreed. A Diffie-Hellman ratchet (as in the Signal
//   Double Ratchet) is needed for that, and is a separate step.
// - The initial root key must come from a key agreement that is not in this module.
// - JavaScript cannot reliably erase memory. "Discarded" means no longer referenced, not zeroed.
// - Node's crypto is used. It has not been audited as part of this project.

import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";

export const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export class RatchetError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "RatchetError";
    this.code = code;
  }
}

const hmac = (key, label) => createHmac("sha256", key).update(label).digest();

// One step: the message key for this counter, and the next chain key.
function step(chainKey) {
  return {
    messageKey: hmac(chainKey, Buffer.from([0x01])),
    nextChainKey: hmac(chainKey, Buffer.from([0x02])),
  };
}

// The header binds the counter into the authenticated data, so a counter cannot be altered unnoticed.
const aadOf = (n, associated) => Buffer.concat([Buffer.from(`snn-ratchet-v1|${n}|`), Buffer.from(associated ?? "")]);

export class ChainRatchet {
  #chainKey;
  #n = 0;
  #skipped = new Map(); // counter -> message key, for messages that arrive out of order
  #maxSkip;

  constructor(chainKey, { maxSkip = 64 } = {}) {
    if (!Buffer.isBuffer(chainKey) || chainKey.length !== KEY_BYTES) {
      throw new RatchetError("BAD_KEY", "مفتاح السلسلة يجب أن يكون 32 بايتاً.");
    }
    if (!Number.isSafeInteger(maxSkip) || maxSkip < 0 || maxSkip > 1000) {
      throw new RatchetError("BAD_LIMIT", "حد الرسائل المتأخرة يجب أن يكون بين 0 و1000.");
    }
    this.#chainKey = Buffer.from(chainKey);
    this.#maxSkip = maxSkip;
  }

  // Sender side: returns the counter and the key for the next message, then advances the chain.
  nextSend() {
    const { messageKey, nextChainKey } = step(this.#chainKey);
    const n = this.#n;
    this.#chainKey = nextChainKey;
    this.#n += 1;
    return { n, key: messageKey };
  }

  // Receiver side: returns the key for counter n. Accepts counters ahead of the current position (within the
  // skip limit), and each key can be used once.
  keyFor(n) {
    if (!Number.isSafeInteger(n) || n < 0) throw new RatchetError("BAD_COUNTER", "رقم الرسالة غير صالح.");
    if (n < this.#n) {
      const key = this.#skipped.get(n);
      if (key === undefined) throw new RatchetError("REPLAY", "الرسالة مستخدمة مسبقاً أو خارج النافذة.");
      this.#skipped.delete(n);
      return key;
    }
    if (n - this.#n > this.#maxSkip) {
      throw new RatchetError("TOO_FAR_AHEAD", "رقم الرسالة بعيد أكثر من الحد المسموح.");
    }
    while (this.#n < n) {
      const { messageKey, nextChainKey } = step(this.#chainKey);
      this.#skipped.set(this.#n, messageKey);
      this.#chainKey = nextChainKey;
      this.#n += 1;
    }
    const { messageKey, nextChainKey } = step(this.#chainKey);
    this.#chainKey = nextChainKey;
    this.#n += 1;
    return messageKey;
  }

  get position() {
    return this.#n;
  }

  get pendingSkipped() {
    return this.#skipped.size;
  }
}

// Encrypts with AES-256-GCM. The counter and an optional associated string are authenticated, not hidden.
export function seal(key, n, plaintext, associated) {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(aadOf(n, associated));
  const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return { n, nonce, body: Buffer.concat([body, cipher.getAuthTag()]) };
}

export function open(key, message, associated) {
  const { n, nonce, body } = message;
  if (body.length < TAG_BYTES) throw new RatchetError("BAD_MESSAGE", "الرسالة قصيرة أكثر من اللازم.");
  const data = body.subarray(0, body.length - TAG_BYTES);
  const tag = body.subarray(body.length - TAG_BYTES);
  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAAD(aadOf(n, associated));
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
  } catch {
    throw new RatchetError("AUTH_FAILED", "فشل التحقق من الرسالة: مفتاح أو محتوى أو رقم غير صحيح.");
  }
}
