import * as crypto from "node:crypto";
import { performance } from "node:perf_hooks";

const {
  decapsulate,
  encapsulate,
  generateKeyPairSync,
  sign,
  timingSafeEqual,
  verify,
} = crypto;

const args = new Set(process.argv.slice(2));
const requireAll = args.has("--require-all");
const expectUnsupported = args.has("--expect-unsupported");
const iterations = 5;
const message = Buffer.from("SmartNode PQC runtime capability probe v1", "utf8");

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return Number(sorted[Math.floor(sorted.length / 2)].toFixed(3));
}

function elapsed(fn) {
  const start = performance.now();
  const value = fn();
  return { value, ms: performance.now() - start };
}

function probeSignature(keyType) {
  let generated;
  let keygenMs;
  try {
    const result = elapsed(() => generateKeyPairSync(keyType));
    generated = result.value;
    keygenMs = result.ms;
  } catch (error) {
    return {
      algorithm: keyType,
      supported: false,
      unavailableCode: error?.code ?? "UNAVAILABLE",
    };
  }

  const signature = sign(null, message, generated.privateKey);
  if (!verify(null, message, generated.publicKey, signature)) {
    throw new Error(`${keyType}: signature verification failed`);
  }
  const altered = Buffer.from(message);
  altered[0] ^= 1;
  if (verify(null, altered, generated.publicKey, signature)) {
    throw new Error(`${keyType}: altered message unexpectedly verified`);
  }

  const signTimes = [];
  const verifyTimes = [];
  for (let i = 0; i < iterations; i++) {
    const signed = elapsed(() => sign(null, message, generated.privateKey));
    signTimes.push(signed.ms);
    const checked = elapsed(() => verify(null, message, generated.publicKey, signed.value));
    verifyTimes.push(checked.ms);
    if (!checked.value) throw new Error(`${keyType}: repeated verification failed`);
  }

  return {
    algorithm: keyType,
    supported: true,
    keygenMs: Number(keygenMs.toFixed(3)),
    publicKeyBytes: generated.publicKey.export({ type: "spki", format: "der" }).length,
    signatureBytes: signature.length,
    signMedianMs: median(signTimes),
    verifyMedianMs: median(verifyTimes),
    alteredMessageRejected: true,
  };
}

function probeKem(keyType) {
  if (typeof encapsulate !== "function" || typeof decapsulate !== "function") {
    return {
      algorithm: keyType,
      supported: false,
      unavailableCode: "KEM_API_UNAVAILABLE",
    };
  }

  let generated;
  let keygenMs;
  try {
    const result = elapsed(() => generateKeyPairSync(keyType));
    generated = result.value;
    keygenMs = result.ms;
  } catch (error) {
    return {
      algorithm: keyType,
      supported: false,
      unavailableCode: error?.code ?? "UNAVAILABLE",
    };
  }

  const encapsulations = [];
  const decapsulations = [];
  let publicCiphertextBytes = 0;
  for (let i = 0; i < iterations; i++) {
    const encapsulated = elapsed(() => encapsulate(generated.publicKey));
    encapsulations.push(encapsulated.ms);
    publicCiphertextBytes = encapsulated.value.ciphertext.length;
    const decapsulated = elapsed(() => decapsulate(generated.privateKey, encapsulated.value.ciphertext));
    decapsulations.push(decapsulated.ms);
    if (!timingSafeEqual(encapsulated.value.sharedKey, decapsulated.value)) {
      throw new Error(`${keyType}: encapsulated and decapsulated secrets differ`);
    }
  }

  return {
    algorithm: keyType,
    supported: true,
    keygenMs: Number(keygenMs.toFixed(3)),
    publicKeyBytes: generated.publicKey.export({ type: "spki", format: "der" }).length,
    ciphertextBytes: publicCiphertextBytes,
    encapsulateMedianMs: median(encapsulations),
    decapsulateMedianMs: median(decapsulations),
    sharedSecretAgreement: true,
  };
}

const report = {
  probe: "smartnode-pqc-runtime-v1",
  runtime: {
    node: process.version,
    openssl: process.versions.openssl ?? null,
    platform: process.platform,
    arch: process.arch,
  },
  iterations,
  results: [
    probeSignature("ml-dsa-65"),
    probeKem("ml-kem-768"),
    probeSignature("slh-dsa-sha2-128s"),
  ],
};

const supported = report.results.filter((item) => item.supported).length;
report.summary = { supported, total: report.results.length };
console.log(JSON.stringify(report, null, 2));

if (requireAll && supported !== report.results.length) {
  process.exitCode = 1;
}
if (expectUnsupported && supported !== 0) {
  process.exitCode = 1;
}
