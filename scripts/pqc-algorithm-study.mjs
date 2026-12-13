// Measures every signature algorithm the running Node/OpenSSL exposes that is a
// candidate for SmartNode (Ed25519 baseline, ML-DSA FIPS 204, SLH-DSA FIPS 205)
// and projects the cost onto SmartNode objects: transactions, commit certificates
// and per-block verification for several validator-set sizes.
// Run: node scripts/pqc-algorithm-study.mjs [iterations=20] [out.json]
// Study only: it activates nothing and changes no protocol, Genesis or key format.
import { generateKeyPairSync, sign, verify } from "node:crypto";
import { writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { cpus, arch } from "node:os";

const ITERATIONS = Number(process.argv[2] ?? 20);
const OUT = process.argv[3] ?? null;
if (!Number.isSafeInteger(ITERATIONS) || ITERATIONS < 3 || ITERATIONS > 1000) {
  console.error("iterations must be 3..1000");
  process.exit(1);
}

const CANDIDATES = [
  { id: "ed25519", family: "EdDSA (classical baseline)", nistLevel: null },
  { id: "ml-dsa-44", family: "ML-DSA (FIPS 204)", nistLevel: 2 },
  { id: "ml-dsa-65", family: "ML-DSA (FIPS 204)", nistLevel: 3 },
  { id: "ml-dsa-87", family: "ML-DSA (FIPS 204)", nistLevel: 5 },
  ...["sha2", "shake"].flatMap((hash) => ["128s", "128f", "192s", "192f", "256s", "256f"].map((p) => ({
    id: `slh-dsa-${hash}-${p}`, family: "SLH-DSA (FIPS 205)", nistLevel: { 128: 1, 192: 3, 256: 5 }[p.slice(0, 3)],
  }))),
  // FN-DSA (Falcon, draft FIPS 206) is listed so its absence is recorded explicitly.
  { id: "fn-dsa-512", family: "FN-DSA / Falcon (draft FIPS 206)", nistLevel: 1 },
];
// Commit certificates need > 2/3 of voting weight; equal weights assumed.
const VALIDATOR_SETS = [4, 21, 100];
const quorum = (n) => Math.floor((2 * n) / 3) + 1;
const ED25519_SIG = 64;
const ED25519_PK = 32;

const median = (v) => { const s = [...v].sort((a, b) => a - b); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const r3 = (n) => Math.round(n * 1000) / 1000;
const time = (fn) => { const t = performance.now(); const v = fn(); return [v, performance.now() - t]; };

function rawPublicKeyBytes(publicKey) {
  try {
    const jwk = publicKey.export({ format: "jwk" });
    const field = jwk.pub ?? jwk.x;
    if (field) return Buffer.from(field, "base64url").length;
  } catch { /* fall through */ }
  return null; // SPKI length is reported separately
}

function measure(candidate) {
  let keys;
  const keygen = [];
  try {
    for (let i = 0; i < Math.min(ITERATIONS, 5); i++) {
      const [k, ms] = time(() => generateKeyPairSync(candidate.id));
      keys = k; keygen.push(ms);
    }
  } catch (error) {
    return { ...candidate, supported: false, reason: error?.code ?? error?.message ?? "UNAVAILABLE" };
  }
  const message = Buffer.from("SmartNode PQC algorithm study v1 | chainId | height | round | blockHash", "utf8");
  const signMs = [];
  const verifyMs = [];
  let signature;
  // SLH-DSA "s" parameter sets sign in hundreds of ms; cap their sign samples.
  const signIterations = /-(128|192|256)s$/.test(candidate.id) ? Math.min(ITERATIONS, 5) : ITERATIONS;
  for (let i = 0; i < signIterations; i++) {
    const [s, ms] = time(() => sign(null, message, keys.privateKey));
    signature = s; signMs.push(ms);
  }
  for (let i = 0; i < ITERATIONS; i++) {
    const [ok, ms] = time(() => verify(null, message, keys.publicKey, signature));
    if (!ok) throw new Error(`${candidate.id}: verification failed`);
    verifyMs.push(ms);
  }
  const altered = Buffer.from(message); altered[0] ^= 1;
  if (verify(null, altered, keys.publicKey, signature)) throw new Error(`${candidate.id}: altered message accepted`);
  const spki = keys.publicKey.export({ type: "spki", format: "der" }).length;
  const publicKeyBytes = rawPublicKeyBytes(keys.publicKey) ?? spki;
  const signatureBytes = signature.length;
  const verify1 = median(verifyMs);
  const isBaseline = candidate.id === "ed25519";
  // Hybrid (AND) objects carry Ed25519 + PQC; the baseline is Ed25519 alone.
  const hybridSig = isBaseline ? ED25519_SIG : ED25519_SIG + signatureBytes;
  const hybridPk = isBaseline ? ED25519_PK : ED25519_PK + publicKeyBytes;
  return {
    ...candidate,
    supported: true,
    publicKeyBytes,
    spkiBytes: spki,
    signatureBytes,
    keygenMedianMs: r3(median(keygen)),
    signMedianMs: r3(median(signMs)),
    verifyMedianMs: r3(verify1),
    samples: { keygen: keygen.length, sign: signMs.length, verify: verifyMs.length },
    projections: {
      hybrid_signature_bytes_per_transaction: hybridSig,
      hybrid_public_key_bytes: hybridPk,
      validator_sets: VALIDATOR_SETS.map((n) => ({
        validators: n,
        quorum_signatures: quorum(n),
        commit_certificate_signature_bytes: quorum(n) * hybridSig,
        // Per-block verification of one certificate on one core, PQC part only (Ed25519 is the baseline row).
        certificate_verify_ms_one_core: r3(quorum(n) * verify1),
        // Each validator signs one prevote and one precommit per round.
        signing_ms_per_validator_per_round: r3(2 * median(signMs)),
      })),
    },
  };
}

const results = CANDIDATES.map(measure);
const report = {
  study: "smartnode-pqc-algorithm-study-v1",
  generated_at: new Date().toISOString(),
  runtime: { node: process.version, openssl: process.versions.openssl, arch: arch(), cpu: cpus()[0]?.model ?? "unknown" },
  iterations: ITERATIONS,
  assumptions: [
    "hybrid AND profile: every signature is Ed25519 plus the PQC signature over one canonical message",
    "commit certificate = floor(2n/3)+1 equal-weight validator signatures, no aggregation",
    "single-threaded verification; real nodes may parallelise",
  ],
  results,
};
if (OUT) writeFileSync(OUT, JSON.stringify(report, null, 2) + "\n");
const table = results.map((r) => r.supported
  ? `${r.id.padEnd(22)} pk=${String(r.publicKeyBytes).padStart(5)} sig=${String(r.signatureBytes).padStart(6)} sign=${String(r.signMedianMs).padStart(9)}ms verify=${String(r.verifyMedianMs).padStart(7)}ms cert@100=${r.projections.validator_sets[2].commit_certificate_signature_bytes}B`
  : `${r.id.padEnd(22)} unsupported (${r.reason})`).join("\n");
console.log(`${report.runtime.node} OpenSSL ${report.runtime.openssl}\n${table}`);
