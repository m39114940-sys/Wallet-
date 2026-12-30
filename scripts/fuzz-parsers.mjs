#!/usr/bin/env node
// Deterministic fuzzer for critical parsers.
// Usage: node scripts/fuzz-parsers.mjs [--seed=N] [--iterations=N]
//
// The fuzzer starts from real, valid artifacts (envelope, keyfile, keystore,
// wallet blob, snapshot manifest, settlement log) and mutates them at the byte
// and field level, so validation after the magic/version check is exercised too.
// Every outcome is classified: a named rejection (error with a code, or a
// message-only Error), an accepted input, or an unnamed outcome (a crash the
// caller cannot classify, e.g. TypeError). Only unnamed outcomes are failures;
// a mutated field that the parser is allowed to ignore is an accepted input.
import { Buffer } from "node:buffer";
import { writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  encodeHybridSignatureEnvelope,
  decodeHybridSignatureEnvelope,
} from "../node/hybrid-signature-envelope.js";
import { encodeHybridConsensusPayload } from "../node/hybrid-validator-envelope.js";
import { parseHybridKeyVault, createLockedHybridKeyPair } from "../chain/pqc/hybrid-key-vault.js";
import { encryptKeyfile, decryptKeyfile } from "../node/keyfile.js";
import { createKeystore, parseKeystoreFile } from "../js/keystore.js";
import { encryptWallet, decryptWallet, WALLET_FORMAT_VERSION } from "../node/wallet-storage.js";
import { verifyStateSnapshot } from "../node/state-snapshot.js";
import { TxSettlementLog, TX_SETTLEMENT_LOG_STORE } from "../node/tx-settlement-log.js";

const PASS = "correct horse battery";
const FAST = 100_000;

function parseArgs(argv) {
  let seed = 1;
  let iterations = 1000;
  for (const arg of argv.slice(2)) {
    if (arg.startsWith("--seed=")) seed = Number(arg.slice("--seed=".length));
    else if (arg.startsWith("--iterations=")) iterations = Number(arg.slice("--iterations=".length));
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

// Mutate a valid buffer: single bit flip, byte replace, truncation, append,
// length-prefix corruption, or a full random rewrite (rare).
function mutateBytes(rng, base) {
  const buf = Buffer.from(base);
  if (buf.length === 0) return Buffer.from([rngInt(rng, 256)]);
  const mode = rngInt(rng, 6);
  if (mode === 0) {
    const i = rngInt(rng, buf.length);
    buf[i] ^= 1 << rngInt(rng, 8);
    return buf;
  }
  if (mode === 1) {
    const i = rngInt(rng, buf.length);
    buf[i] = rngInt(rng, 256);
    return buf;
  }
  if (mode === 2) {
    return buf.subarray(0, rngInt(rng, buf.length + 1));
  }
  if (mode === 3) {
    const extra = Buffer.alloc(rngInt(rng, 8) + 1);
    for (let i = 0; i < extra.length; i++) extra[i] = rngInt(rng, 256);
    return Buffer.concat([buf, extra]);
  }
  if (mode === 4) {
    // Corrupt a 4-byte big-endian length field near the start.
    const at = rngInt(rng, Math.min(16, Math.max(1, buf.length - 4)));
    buf.writeUInt32BE(rngInt(rng, 0xffffffff), at);
    return buf;
  }
  const out = Buffer.alloc(buf.length);
  for (let i = 0; i < out.length; i++) out[i] = rngInt(rng, 256);
  return out;
}

// Field-level mutation of a JSON-shaped artifact: change a scalar, drop a key,
// duplicate a key, or replace a nested value with the wrong type.
function mutateObject(rng, value, depth = 0) {
  if (value === null || typeof value !== "object") return value;
  const clone = Array.isArray(value) ? value.slice() : { ...value };
  const keys = Object.keys(clone);
  if (keys.length === 0) return clone;
  const key = keys[rngInt(rng, keys.length)];
  const mode = rngInt(rng, 5);
  if (mode === 0) delete clone[key];
  else if (mode === 1) clone[key] = rngInt(rng, 4);
  else if (mode === 2) clone[key] = null;
  else if (mode === 3 && depth < 3 && clone[key] && typeof clone[key] === "object") {
    clone[key] = mutateObject(rng, clone[key], depth + 1);
  } else if (typeof value[key] === "string") {
    clone[key] = value[key].slice(0, -1) + (value[key].slice(-1) === "a" ? "b" : "a");
  } else clone[key] = rngInt(rng, 0xffffffff);
  return clone;
}

function duplicateKeyJson(rng, value) {
  const text = JSON.stringify(value);
  const at = text.indexOf("{");
  if (at < 0) return text;
  return text.slice(0, at + 1) + '"version":1,' + text.slice(at + 1);
}

function classify(error) {
  if (!error || typeof error !== "object") return "unnamed";
  if (typeof error.code === "string" && error.code.length > 0) return "named";
  if (error instanceof TypeError || error instanceof RangeError || error instanceof ReferenceError) return "unnamed";
  if (typeof error.message === "string" && error.message.length > 0) return "message_only";
  return "unnamed";
}

function record(results, target, outcome, detail) {
  const bucket = results[target];
  bucket[outcome] = (bucket[outcome] || 0) + 1;
  if (outcome === "named" && typeof detail === "string") bucket.codes.add(detail);
  if ((outcome === "unnamed" || outcome === "accepted") && bucket.examples.length < 5) {
    bucket.examples.push(detail);
  }
}

const { seed, iterations } = parseArgs(process.argv);
const rng = makeRng(seed);
const freshBucket = () => ({ named: 0, message_only: 0, accepted: 0, unnamed: 0, codes: new Set(), examples: [] });
const results = {
  decodeHybridSignatureEnvelope: freshBucket(),
  parseHybridKeyVault: freshBucket(),
  decryptKeyfile: freshBucket(),
  parseKeystoreFile: freshBucket(),
  decryptWallet: freshBucket(),
  verifyStateSnapshot: freshBucket(),
  txSettlementLogLoad: freshBucket(),
};

const tempRoot = join(tmpdir(), `b83-fuzz-${process.pid}`);
mkdirSync(tempRoot, { recursive: true });

function cleanup() {
  try { rmSync(tempRoot, { recursive: true, force: true }); } catch {}
}
process.on("exit", cleanup);

// --- valid seeds -----------------------------------------------------------
const payload = encodeHybridConsensusPayload({
  chainId: "snn-fuzz-test",
  protocolVersion: 1,
  operation: "prevote",
  validatorId: "a".repeat(64),
  height: 7,
  round: 1,
  targetHash: "b".repeat(64),
});
const validEnvelope = encodeHybridSignatureEnvelope({
  payload,
  ed25519KeyId: "1".repeat(64),
  ed25519Signature: Buffer.alloc(64, 0x11),
  mldsa65KeyId: "2".repeat(64),
  mldsa65Signature: Buffer.alloc(3309, 0x22),
});
const validKeyfile = encryptKeyfile(
  { publicKey: "ab".repeat(32), privateKeyDer: "cd".repeat(48), tls: { key: "k", cert: "c" } },
  PASS,
  FAST,
);
const { keystore } = await createKeystore(PASS, FAST);
const validWallet = encryptWallet(
  { version: WALLET_FORMAT_VERSION, createdAt: 1, accounts: [], metadata: null },
  "password123",
);
const validVault = (await createLockedHybridKeyPair(PASS, { enabled: true, iterations: FAST })).vault;
const validManifest = {
  format: "snn-state-snapshot",
  version: 1,
  chainId: "snn-fuzz-test",
  genesisHash: "0".repeat(64),
  height: 0,
  stateRoot: null,
  timestamp: 0,
  transactionCount: 0,
  segmentCount: 0,
  segments: [],
};
const validSettlement = {
  version: 1,
  store: TX_SETTLEMENT_LOG_STORE,
  identity: "id",
  sequence: 0,
  entries: [],
};

for (let i = 0; i < iterations; i++) {
  // 1. decodeHybridSignatureEnvelope
  try {
    const input = rng() < 0.8 ? mutateBytes(rng, validEnvelope) : randomBytesBuf(rng, 160);
    decodeHybridSignatureEnvelope(input);
    record(results, "decodeHybridSignatureEnvelope", "accepted", { seed, iteration: i, input: input.toString("hex").slice(0, 120) });
  } catch (error) {
    record(results, "decodeHybridSignatureEnvelope", classify(error), error?.code);
  }

  // 2. parseHybridKeyVault / decryptKeyfile / parseKeystoreFile / decryptWallet
  try {
    const mode = rngInt(rng, 4);
    const input = mode === 0
      ? mutateObject(rng, validVault)
      : mode === 1
        ? JSON.parse(duplicateKeyJson(rng, validVault))
        : mode === 2
          ? randomBytesBuf(rng, 96).toString("utf8")
          : JSON.stringify(mutateObject(rng, validVault));
    parseHybridKeyVault(input);
    record(results, "parseHybridKeyVault", "accepted", { seed, iteration: i });
  } catch (error) {
    record(results, "parseHybridKeyVault", classify(error), error?.code);
  }

  try {
    const input = rng() < 0.7
      ? mutateObject(rng, validKeyfile)
      : mutateBytes(rng, Buffer.from(JSON.stringify(validKeyfile)));
    decryptKeyfile(typeof input === "object" && input !== null && !Buffer.isBuffer(input) ? input : input, PASS);
    record(results, "decryptKeyfile", "accepted", { seed, iteration: i });
  } catch (error) {
    record(results, "decryptKeyfile", classify(error), error?.code);
  }

  try {
    const mode = rngInt(rng, 3);
    const text = mode === 0
      ? JSON.stringify(mutateObject(rng, keystore))
      : mode === 1
        ? duplicateKeyJson(rng, keystore)
        : randomBytesBuf(rng, 96).toString("utf8");
    parseKeystoreFile(text);
    record(results, "parseKeystoreFile", "accepted", { seed, iteration: i });
  } catch (error) {
    record(results, "parseKeystoreFile", classify(error), error?.code);
  }

  try {
    const input = rng() < 0.7
      ? mutateObject(rng, validWallet)
      : mutateBytes(rng, Buffer.from(JSON.stringify(validWallet)));
    const out = decryptWallet(input, "password123");
    record(results, "decryptWallet", "accepted", { seed, iteration: i, input: JSON.stringify(input).slice(0, 400), out: JSON.stringify(out).slice(0, 120) });
  } catch (error) {
    record(results, "decryptWallet", classify(error), error?.code);
  }

  try {
    const manifest = rngInt(rng, 5) === 0 ? null : mutateObject(rng, validManifest);
    await verifyStateSnapshot({ manifest, blocks: [], config: { chainId: "snn-fuzz-test" } });
    record(results, "verifyStateSnapshot", "accepted", { seed, iteration: i });
  } catch (error) {
    record(results, "verifyStateSnapshot", classify(error), error?.code);
  }

  // 7. TxSettlementLog recovery
  try {
    const file = join(tempRoot, `settlement-${i}.json`);
    const text = rng() < 0.6
      ? JSON.stringify(mutateObject(rng, validSettlement))
      : mutateBytes(rng, Buffer.from(JSON.stringify(validSettlement)));
    writeFileSync(file, typeof text === "string" ? text : text);
    const log = new TxSettlementLog(file, { identity: "id" });
    log.load();
    record(results, "txSettlementLogLoad", "accepted", { seed, iteration: i });
  } catch (error) {
    record(results, "txSettlementLogLoad", classify(error), error?.code);
  }
}

const targets = {};
let unnamedTotal = 0;
for (const [name, bucket] of Object.entries(results)) {
  targets[name] = {
    named: bucket.named,
    message_only: bucket.message_only,
    accepted: bucket.accepted,
    unnamed: bucket.unnamed,
    distinctCodes: [...bucket.codes].sort(),
    examples: bucket.examples,
  };
  unnamedTotal += bucket.unnamed;
}
const summary = { seed, iterations, targets, unnamedTotal };
process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
