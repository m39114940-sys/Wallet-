// Single crypto interface. Adapters for Ed25519, ML-DSA-65 and ML-KEM-768.
// Fail-closed: an algorithm that is not allowed is rejected before any operation.

import { createPrivateKey, createPublicKey, sign as cryptoSign, verify as cryptoVerify } from "node:crypto";
import { assertAlgorithmAllowed } from "./policy.js";
import { createMlDsa65Provider } from "./provider.js";
import * as mlkem from "./mlkem768.js";

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

function toBytes(v) {
  if (v instanceof Uint8Array) return v;
  if (Buffer.isBuffer(v)) return new Uint8Array(v);
  if (typeof v === "string") {
    // hex string
    if (/^[0-9a-fA-F]+$/.test(v) && v.length % 2 === 0) return new Uint8Array(Buffer.from(v, "hex"));
  }
  throw new Error("CRYPTO_ABSTRACTION_BAD_INPUT");
}

function edPrivateKey(seedBytes) {
  const seed = toBytes(seedBytes);
  if (seed.length !== 32) throw new Error("CRYPTO_ABSTRACTION_BAD_ED25519_SEED");
  const der = Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(seed)]);
  return createPrivateKey({ key: der, format: "der", type: "pkcs8" });
}

export class CryptoAbstraction {
  constructor() {
    this.mldsa = createMlDsa65Provider();
  }

  sign(algorithm, privateKey, message, options) {
    const alg = assertAlgorithmAllowed(algorithm, "signing");
    const msg = Buffer.from(toBytes(message));
    const ctx = options?.context instanceof Uint8Array ? options.context : (options?.context ? new Uint8Array(options.context) : new Uint8Array(0));
    if (alg === "ed25519") {
      const key = edPrivateKey(privateKey);
      return new Uint8Array(cryptoSign(null, msg, key));
    }
    if (alg === "ml-dsa-65") {
      const sk = toBytes(privateKey);
      const signOptions = { context: ctx };
      if (options?.randomness) signOptions.randomness = toBytes(options.randomness);
      return new Uint8Array(this.mldsa.sign(sk, msg, signOptions));
    }
    throw new Error("CRYPTO_ABSTRACTION_UNSUPPORTED");
  }

  verify(algorithm, publicKey, message, signature, options) {
    const alg = assertAlgorithmAllowed(algorithm, "signing");
    const msg = Buffer.from(toBytes(message));
    const sig = toBytes(signature);
    const ctx = options?.context instanceof Uint8Array ? options.context : (options?.context ? new Uint8Array(options.context) : new Uint8Array(0));
    if (alg === "ed25519") {
      const pk = toBytes(publicKey);
      if (pk.length !== 32) return false;
      const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(pk)]), format: "der", type: "spki" });
      try { return cryptoVerify(null, msg, key, Buffer.from(sig)) === true; } catch { return false; }
    }
    if (alg === "ml-dsa-65") {
      const pk = toBytes(publicKey);
      return this.mldsa.verify(pk, msg, sig, { context: ctx });
    }
    return false;
  }

  keyGen(algorithm, seed) {
    const alg = assertAlgorithmAllowed(algorithm, algorithm === "ml-kem-768" ? "kem" : "signing");
    if (alg === "ed25519") {
      const seedBytes = toBytes(seed);
      const priv = edPrivateKey(seedBytes);
      const pub = createPublicKey(priv).export({ format: "der", type: "spki" });
      return { publicKey: new Uint8Array(pub.subarray(ED25519_SPKI_PREFIX.length)), privateKey: seedBytes };
    }
    if (alg === "ml-dsa-65") {
      const s = toBytes(seed);
      const { publicKey, secretKey } = this.mldsa.keygen(s);
      return { publicKey, privateKey: secretKey };
    }
    if (alg === "ml-kem-768") {
      const s = seed ? toBytes(seed) : undefined;
      const { publicKey, secretKey } = mlkem.keygen(s);
      return { publicKey, privateKey: secretKey };
    }
    throw new Error("CRYPTO_ABSTRACTION_UNSUPPORTED");
  }

  kemEncaps(algorithm, publicKey, message) {
    const alg = assertAlgorithmAllowed(algorithm, "kem");
    if (alg !== "ml-kem-768") throw new Error("CRYPTO_ABSTRACTION_UNSUPPORTED");
    return mlkem.encaps(toBytes(publicKey), message ? toBytes(message) : undefined);
  }

  kemDecaps(algorithm, ciphertext, secretKey) {
    const alg = assertAlgorithmAllowed(algorithm, "kem");
    if (alg !== "ml-kem-768") throw new Error("CRYPTO_ABSTRACTION_UNSUPPORTED");
    return mlkem.decaps(toBytes(ciphertext), toBytes(secretKey));
  }
}

export function createCryptoAbstraction() {
  return new CryptoAbstraction();
}
