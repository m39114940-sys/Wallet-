// Production hybrid signer boundary for Ed25519 + ML-DSA-65.
//
// This module signs one canonical payload with both required algorithms and emits
// the existing hybrid signature envelope. It never emits a classical-only result:
// if either half cannot be produced or verified, signing fails closed.
//
// Anti-equivocation is preserved through a durable reservation record keyed by
// the (chain, validator, height, round, operation) tuple. A conflicting retry is
// rejected and the record is not reset.
import { randomBytes, createPrivateKey, createPublicKey, sign as cryptoSign } from "node:crypto";
import { createHash } from "../chain/pqc/hash-engine.js";
import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { Buffer } from "node:buffer";
import { encodeHybridConsensusPayload } from "./hybrid-validator-envelope.js";
import { encodeHybridSignatureEnvelope } from "./hybrid-signature-envelope.js";
import { verifyHybridSignatureEnvelope } from "./hybrid-signature-verifier.js";
import { HYBRID_MLDSA_CONTEXT } from "./hybrid-signature-verifier.js";
import { createMlDsa65Provider } from "../chain/pqc/provider.js";
import { createCryptoAbstraction } from "../chain/pqc/crypto-abstraction.js";

export const supportsNativeMlDsa = (() => {
  const parts = String(process.versions.node || "").split(".").map(Number);
  const major = Number.isFinite(parts[0]) ? parts[0] : 0;
  const minor = Number.isFinite(parts[1]) ? parts[1] : 0;
  return major > 24 || (major === 24 && minor >= 8);
})();

function requireNativeMlDsa() {
  if (!supportsNativeMlDsa) {
    throw new HybridSignerError("HYBRID_SIGNER_NODE_VERSION", "ML-DSA-65 hybrid signing requires Node.js >= 24.8.0");
  }
}

export class HybridSignerError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "HybridSignerError";
    this.code = code;
  }
}

const fail = (code, message) => {
  throw new HybridSignerError(code, message);
};

function toBuffer(value) {
  if (Buffer.isBuffer(value)) return Buffer.from(value);
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value === "string") {
    if (/^[0-9a-fA-F]+$/.test(value) && value.length % 2 === 0 && value.length > 0) {
      return Buffer.from(value, "hex");
    }
    return Buffer.from(value, "utf8");
  }
  if (value && typeof value === "object") {
    if (value.payload !== undefined) {
      try { return Buffer.from(encodeHybridConsensusPayload(value)); } catch {}
    }
    if (value.chainId !== undefined && value.operation !== undefined) {
      try { return Buffer.from(encodeHybridConsensusPayload(value)); } catch {}
    }
  }
  throw new HybridSignerError("HYBRID_SIGNER_BAD_PAYLOAD", "payload must be bytes, hex, text, or a canonical hybrid payload object");
}

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function tupleKey(tuple) {
  return JSON.stringify(tuple);
}

function normalizeSeed(value) {
  if (value instanceof Uint8Array) return Uint8Array.from(value);
  if (Buffer.isBuffer(value)) return Uint8Array.from(value);
  if (typeof value === "string" && /^[0-9a-fA-F]{64}$/.test(value)) {
    return Uint8Array.from(Buffer.from(value, "hex"));
  }
  return null;
}

export class HybridSigner {
  constructor(options = {}) {
    const opts = (options && typeof options === "object") ? options : {};
    this.chainId = opts.chainId ?? opts.chain ?? null;
    this.validatorId = opts.validatorId ?? opts.validator ?? null;
    this.context = opts.context ?? HYBRID_MLDSA_CONTEXT;
    if (!(this.context instanceof Uint8Array)) {
      this.context = Uint8Array.from(this.context);
    }

    // Ed25519 key material.
    this.keyProvider = opts.keyProvider ?? opts.provider ?? opts.ed25519Provider ?? null;
    let seed = normalizeSeed(opts.ed25519Seed ?? opts.seed ?? opts.privateKeySeed ?? opts.ed25519PrivateKey);
    if (!seed && typeof opts.ed25519PrivateKeyDer === "string") {
      const hex = opts.ed25519PrivateKeyDer.trim();
      if (/^[0-9a-fA-F]{64}$/.test(hex)) seed = Uint8Array.from(Buffer.from(hex, "hex"));
    }
    this.ed25519Seed = seed;
    if (!this.keyProvider && !this.ed25519Seed) {
      throw new HybridSignerError("HYBRID_SIGNER_BAD_KEY", "an Ed25519 key provider or seed is required");
    }

    requireNativeMlDsa();
    // ML-DSA-65 key material.
    const mlProvider = createMlDsa65Provider();
    let mlSeed = normalizeSeed(opts.mldsaSeed ?? opts.mlDsaSeed ?? opts.pqcSeed);
    let mlPair = opts.mldsaKeyPair ?? opts.mlDsaKeyPair ?? opts.keyPair ?? null;
    if (!mlPair && mlSeed) {
      mlPair = mlProvider.keygen(mlSeed);
    }
    if (!mlPair || !mlPair.publicKey || !mlPair.secretKey) {
      // Allow raw secret/public keys.
      const secret = normalizeSeed(opts.mldsaSecretKey ?? opts.mlDsaSecretKey ?? opts.mldsaPrivateKey);
      const publicKeyBytes = opts.mldsaPublicKey ?? opts.mlDsaPublicKey ?? opts.mldsaPublicKeyBytes ?? null;
      if (secret && publicKeyBytes) {
        mlPair = { secretKey: secret, publicKey: publicKeyBytes };
      }
    }
    if (!mlPair || !mlPair.secretKey || !mlPair.publicKey) {
      throw new HybridSignerError("HYBRID_SIGNER_BAD_KEY", "an ML-DSA-65 key pair or seed is required");
    }
    this.mlDsaProvider = mlProvider;
    this.cryptoAbstraction = createCryptoAbstraction();
    this.mldsaPublicKey = mlPair.publicKey instanceof Uint8Array ? mlPair.publicKey : Uint8Array.from(mlPair.publicKey);
    this.mldsaSecretKey = mlPair.secretKey instanceof Uint8Array ? mlPair.secretKey : Uint8Array.from(mlPair.secretKey);
    if (this.mldsaPublicKey.length !== 1952 || this.mldsaSecretKey.length !== 4032) {
      throw new HybridSignerError("HYBRID_SIGNER_BAD_KEY", "ML-DSA-65 key has an invalid length");
    }

    this.anchor = opts.anchor ?? opts.antiRollbackAnchor ?? null;
    this.dataDir = opts.dataDir ?? opts.journalDir ?? null;
    if (this.dataDir) mkdirSync(this.dataDir, { recursive: true });
    this.statePath = this.dataDir ? join(this.dataDir, "hybrid-signer-reservations.json") : null;
    this.records = new Map();
    this.loadState();
  }

  loadState() {
    if (!this.statePath || !existsSync(this.statePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.statePath, "utf8"));
      if (parsed && parsed.version === 1 && parsed.records && typeof parsed.records === "object") {
        for (const [key, value] of Object.entries(parsed.records)) {
          this.records.set(key, value);
        }
      }
    } catch {
      fail("HYBRID_SIGNER_STATE_CORRUPT", "hybrid signer reservation state is corrupt");
    }
  }

  saveState() {
    if (!this.statePath) return;
    const records = {};
    for (const [key, value] of this.records.entries()) records[key] = value;
    const tmp = this.statePath + ".tmp";
    writeFileSync(tmp, JSON.stringify({ version: 1, records }, null, 2), { mode: 0o600 });
    renameSync(tmp, this.statePath);
  }

  ed25519PublicKeyBytes() {
    if (this.keyProvider && typeof this.keyProvider.publicKey === "string") {
      return Uint8Array.from(Buffer.from(this.keyProvider.publicKey, "hex"));
    }
    // Derive public key from seed through Node crypto.
    const der = Buffer.from("302e020100300506032b657004220420" + Buffer.from(this.ed25519Seed).toString("hex"), "hex");
    const pk = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
    const spki = createPublicKey(pk).export({ format: "der", type: "spki" });
    return Uint8Array.from(spki.subarray(12));
  }

  async signEd25519(payload) {
    if (this.keyProvider && typeof this.keyProvider.sign === "function") {
      const raw = await this.keyProvider.sign(payload);
      const bytes = raw instanceof Uint8Array ? raw : Uint8Array.from(raw);
      if (bytes.length !== 64) {
        throw new HybridSignerError("HYBRID_SIGNER_BAD_SIGNATURE", "Ed25519 signature has an invalid length");
      }
      return bytes;
    }
    const der = Buffer.from("302e020100300506032b657004220420" + Buffer.from(this.ed25519Seed).toString("hex"), "hex");
    const privateKey = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
    const signature = Buffer.from(this.cryptoAbstraction.sign("ed25519", this.ed25519Seed, payload));
    if (signature.length !== 64) {
      throw new HybridSignerError("HYBRID_SIGNER_BAD_SIGNATURE", "Ed25519 signature has an invalid length");
    }
    return Uint8Array.from(signature);
  }

  checkAnchor(height) {
    if (this.anchor && typeof this.anchor.check === "function") {
      this.anchor.check(height);
      return;
    }
    if (this.anchor && Number.isSafeInteger(this.anchor.minHeight) && height < this.anchor.minHeight) {
      fail("HYBRID_SIGNER_ROLLBACK", "signing height is below the anti-rollback anchor");
    }
  }

  async sign(input) {
    let payload;
    try {
      payload = toBuffer(input);
    } catch (error) {
      throw error instanceof HybridSignerError ? error : new HybridSignerError("HYBRID_SIGNER_BAD_PAYLOAD", error.message);
    }
    if (payload.length === 0 || payload.length > 4096) {
      fail("HYBRID_SIGNER_BAD_PAYLOAD", "payload length is out of range");
    }

    // Determine tuple and height for anti-equivocation when a canonical payload object was supplied.
    let tuple = null;
    let height = null;
    if (input && typeof input === "object" && !Buffer.isBuffer(input) && !(input instanceof Uint8Array)) {
      if (typeof input.height === "number") height = input.height;
      if (input.chainId && input.validatorId && Number.isSafeInteger(input.height)) {
        tuple = [input.chainId, input.validatorId, input.height, input.round ?? 0, input.operation ?? "unknown"];
      }
    }
    if (height !== null) this.checkAnchor(height);

    const payloadHash = sha256Hex(payload);
    const tupleKeyString = tuple ? tupleKey(tuple) : null;

    if (tupleKeyString) {
      const existing = this.records.get(tupleKeyString);
      if (existing) {
        if (existing.payloadHash !== payloadHash) {
          fail("HYBRID_SIGNER_CONFLICT", "signing tuple conflicts with a previous request");
        }
        if (existing.status === "signed" && existing.envelope) {
          return Buffer.from(existing.envelope, "hex");
        }
        if (existing.status === "reserved" || existing.status === "failed") {
          fail("HYBRID_SIGNER_OUTCOME_UNKNOWN", "signing outcome for this tuple is unresolved");
        }
      }
      this.records.set(tupleKeyString, {
        tuple,
        payloadHash,
        status: "reserved",
        createdAt: new Date().toISOString(),
      });
      this.saveState();
    }

    const edPublicKey = this.ed25519PublicKeyBytes();
    const edKeyId = sha256Hex(Buffer.from(edPublicKey));
    const mlKeyId = sha256Hex(Buffer.from(this.mldsaPublicKey));

    let edSignature;
    let mlSignature;
    try {
      edSignature = await this.signEd25519(payload);
      mlSignature = this.cryptoAbstraction.sign("ml-dsa-65", this.mldsaSecretKey, payload, { context: this.context });
    } catch (error) {
      if (tupleKeyString) {
        const record = this.records.get(tupleKeyString);
        if (record) {
          record.status = "failed";
          this.saveState();
        }
      }
      throw error instanceof HybridSignerError
        ? error
        : new HybridSignerError("HYBRID_SIGNER_SIGNING_FAILED", error?.message || "hybrid signing failed");
    }

    if (!(edSignature instanceof Uint8Array) || edSignature.length !== 64) {
      fail("HYBRID_SIGNER_BAD_SIGNATURE", "Ed25519 signature has an invalid length");
    }
    if (!(mlSignature instanceof Uint8Array) || mlSignature.length !== 3309) {
      fail("HYBRID_SIGNER_BAD_SIGNATURE", "ML-DSA-65 signature has an invalid length");
    }

    // Verify both halves before emitting an envelope.
    const envelope = encodeHybridSignatureEnvelope({
      payload,
      ed25519KeyId: edKeyId,
      ed25519Signature: Buffer.from(edSignature),
      mldsa65KeyId: mlKeyId,
      mldsa65Signature: Buffer.from(mlSignature),
    });

    const ok = await verifyHybridSignatureEnvelope({
      envelope,
      ed25519PublicKey: Buffer.from(edPublicKey),
      mldsa65PublicKey: Buffer.from(this.mldsaPublicKey),
    });
    if (ok !== true) {
      if (tupleKeyString) {
        const record = this.records.get(tupleKeyString);
        if (record) {
          record.status = "failed";
          this.saveState();
        }
      }
      fail("HYBRID_SIGNER_VERIFICATION_FAILED", "produced hybrid signature did not verify");
    }

    if (tupleKeyString) {
      const record = this.records.get(tupleKeyString);
      if (record) {
        record.status = "signed";
        record.envelope = Buffer.from(envelope).toString("hex");
        this.saveState();
      }
    }

    return Buffer.from(envelope);
  }

  getEd25519PublicKey() {
    return Buffer.from(this.ed25519PublicKeyBytes()).toString("hex");
  }

  getMlDsaPublicKey() {
    return Buffer.from(this.mldsaPublicKey);
  }

  async verify(envelope, ed25519PublicKey, mldsa65PublicKey) {
    const toBuffer = (value) => {
      if (Buffer.isBuffer(value)) return Buffer.from(value);
      if (value instanceof Uint8Array) return Buffer.from(value);
      if (typeof value === "string" && /^[0-9a-fA-F]+$/.test(value) && value.length % 2 === 0) {
        return Buffer.from(value, "hex");
      }
      return Buffer.from(value);
    };
    return verifyHybridSignatureEnvelope({
      envelope,
      ed25519PublicKey: toBuffer(ed25519PublicKey),
      mldsa65PublicKey: toBuffer(mldsa65PublicKey),
    });
  }
}

export function createHybridSigner(options) {
  return new HybridSigner(options);
}

// Convenience function for callers that do not need an instance.
export async function signHybridPayload(options) {
  const signer = new HybridSigner(options);
  const payload = options?.payload ?? options?.message ?? options?.data;
  return signer.sign(payload);
}
