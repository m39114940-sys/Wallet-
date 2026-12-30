#!/usr/bin/env node
// Deterministic fuzzer for critical parsers.
// Usage: node scripts/fuzz-parsers.mjs [--seed=N] [--iterations=N]
import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import { writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeHybridSignatureEnvelope } from "../node/hybrid-signature-envelope.js";
import { parseHybridKeyVault } from "../chain/pqc/hybrid-key-vault.js";
import { decryptKeyfile } from "../node/keyfile.js";
import { parseKeystoreFile } from "../js/keystore.js";
import { decryptWallet } from "../node/wallet-storage.js";
import { verifyStateSnapshot } from "../node/state-snapshot.js";
import { TxSettlementLog } from "../node/tx-settlement-log.js";

function parseArgs(argv) {
  let seed = 1;
  let iterations = 1000;
  for (const arg of argv.slice(2)) {
    if (arg.startsWith("--seed=")) seed = Number(arg.slice("--seed=".length));
    else if (arg.startsWith("--iterations=")) iterations = Number(arg.slice("--iterations=".length));
    else if (/^\d+$/.test(arg)) {
      if (seed === 1 && arg !== argv[2]) seed = Number(arg);
      else iterations = Number(arg);
    }
  }
  if (!Number.isInteger(seed)) seed = 1;
  if (!Number.isInteger(iterations) || iterations < 1) iterations = 1000;
  return { seed, iterations };
}

function makeRng(seed) {
  let state = seed >>> 0;
  return function rng() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function rngInt(rng, max) {
  return Math.floor(rng() * max);
}

function randomBytesBuf(rng, maxLen) {
  const len = rngInt(rng, maxLen + 1);
  const out = Buffer.alloc(len);
  for (let i = 0; i < len; i++) out[i] = rngInt(rng, 256);
  return out;
}

function mutateBytes(rng, base) {
  const buf = Buffer.from(base);
  if (buf.length === 0) return Buffer.from([rngInt(rng, 256)]);
  const mode = rngInt(rng, 5);
  if (mode === 0) {
    const i = rngInt(rng, buf.length);
    buf[i] ^= 1 << rngInt(rng, 8);
    return buf;
  }
  if (mode === 1) {
    return buf.subarray(0, rngInt(rng, buf.length + 1));
  }
  if (mode === 2) {
    const extra = Buffer.alloc(rngInt(rng, 8) + 1);
    for (let i = 0; i < extra.length; i++) extra[i] = rngInt(rng, 256);
    return Buffer.concat([buf, extra]);
  }
  if (mode === 3 && buf.length > 6) {
    const i = rngInt(rng, buf.length - 5) + 5;
    buf[i] = rngInt(rng, 256);
    return buf;
  }
  const out = Buffer.alloc(buf.length);
  for (let i = 0; i < out.length; i++) out[i] = rngInt(rng, 256);
  return out;
}

function namedError(error) {
  return Boolean(error && typeof error === "object" && (typeof error.code === "string" || typeof error.message === "string"));
}

function record(results, target, outcome, detail) {
  const bucket = results[target];
  bucket[outcome] = (bucket[outcome] || 0) + 1;
  if (outcome !== "named" && bucket.examples.length < 5) {
    bucket.examples.push(detail);
  }
}

const { seed, iterations } = parseArgs(process.argv);
const rng = makeRng(seed);
const results = {
  decodeHybridSignatureEnvelope: { named: 0, unexpected_return: 0, unnamed: 0, examples: [] },
  parseHybridKeyVault: { named: 0, unexpected_return: 0, unnamed: 0, examples: [] },
  decryptKeyfile: { named: 0, unexpected_return: 0, unnamed: 0, examples: [] },
  parseKeystoreFile: { named: 0, unexpected_return: 0, unnamed: 0, examples: [] },
  decryptWallet: { named: 0, unexpected_return: 0, unnamed: 0, examples: [] },
  verifyStateSnapshot: { named: 0, unexpected_return: 0, unnamed: 0, examples: [] },
  txSettlementLogLoad: { named: 0, unexpected_return: 0, unnamed: 0, examples: [] },
};

const tempRoot = join(tmpdir(), `b83-fuzz-${process.pid}`);
mkdirSync(tempRoot, { recursive: true });

function cleanup() {
  try { rmSync(tempRoot, { recursive: true, force: true }); } catch {}
}
process.on("exit", cleanup);

const validEnvelopeBase = Buffer.from("SNNV", "ascii");

for (let i = 0; i < iterations; i++) {
  // 1. decodeHybridSignatureEnvelope
  try {
    const input = rng() < 0.5 ? randomBytesBuf(rng, 128) : mutateBytes(rng, validEnvelopeBase);
    decodeHybridSignatureEnvelope(input);
    record(results, "decodeHybridSignatureEnvelope", "unexpected_return", { seed, iteration: i, input: input.toString("hex").slice(0, 120) });
  } catch (error) {
    if (namedError(error)) record(results, "decodeHybridSignatureEnvelope", "named", null);
    else record(results, "decodeHybridSignatureEnvelope", "unnamed", { seed, iteration: i, error: String(error) });
  }

  // 2. parseHybridKeyVault
  try {
    let input;
    const choice = rngInt(rng, 4);
    if (choice === 0) input = randomBytesBuf(rng, 64).toString("utf8");
    else if (choice === 1) input = {};
    else if (choice === 2) input = randomBytesBuf(rng, 64);
    else input = "{";
    parseHybridKeyVault(input);
    record(results, "parseHybridKeyVault", "unexpected_return", { seed, iteration: i });
  } catch (error) {
    if (namedError(error)) record(results, "parseHybridKeyVault", "named", null);
    else record(results, "parseHybridKeyVault", "unnamed", { seed, iteration: i, error: String(error) });
  }

  // 3. decryptKeyfile
  try {
    decryptKeyfile(randomBytesBuf(rng, 64), "passphrase");
    record(results, "decryptKeyfile", "unexpected_return", { seed, iteration: i });
  } catch (error) {
    if (namedError(error)) record(results, "decryptKeyfile", "named", null);
    else record(results, "decryptKeyfile", "unnamed", { seed, iteration: i, error: String(error) });
  }

  // 4. parseKeystoreFile
  try {
    const text = rng() < 0.5 ? randomBytesBuf(rng, 64).toString("utf8") : "{}";
    parseKeystoreFile(text);
    record(results, "parseKeystoreFile", "unexpected_return", { seed, iteration: i });
  } catch (error) {
    if (namedError(error)) record(results, "parseKeystoreFile", "named", null);
    else record(results, "parseKeystoreFile", "unnamed", { seed, iteration: i, error: String(error) });
  }

  // 5. decryptWallet
  try {
    decryptWallet(randomBytesBuf(rng, 64), "password");
    record(results, "decryptWallet", "unexpected_return", { seed, iteration: i });
  } catch (error) {
    if (namedError(error)) record(results, "decryptWallet", "named", null);
    else record(results, "decryptWallet", "unnamed", { seed, iteration: i, error: String(error) });
  }

  // 6. verifyStateSnapshot
  try {
    const manifest = rng() < 0.5 ? null : { format: "x", version: rngInt(rng, 3) };
    await verifyStateSnapshot({ manifest, blocks: [], config: { chainId: "x" } });
    record(results, "verifyStateSnapshot", "unexpected_return", { seed, iteration: i });
  } catch (error) {
    if (namedError(error)) record(results, "verifyStateSnapshot", "named", null);
    else record(results, "verifyStateSnapshot", "unnamed", { seed, iteration: i, error: String(error) });
  }

  // 7. TxSettlementLog recovery
  try {
    const file = join(tempRoot, `settlement-${i}.json`);
    writeFileSync(file, randomBytesBuf(rng, 256));
    const log = new TxSettlementLog(file, { identity: "id" });
    log.load();
    record(results, "txSettlementLogLoad", "unexpected_return", { seed, iteration: i });
  } catch (error) {
    if (namedError(error)) record(results, "txSettlementLogLoad", "named", null);
    else record(results, "txSettlementLogLoad", "unnamed", { seed, iteration: i, error: String(error) });
  }
}

const summary = {
  seed,
  iterations,
  targets: results,
  unnamedTotal: Object.values(results).reduce((sum, value) => sum + value.unnamed + value.unexpected_return, 0),
};
process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
