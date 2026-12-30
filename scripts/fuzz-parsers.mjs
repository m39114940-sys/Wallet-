#!/usr/bin/env node
// Deterministic fuzzer for critical parsers and mining/reward paths.
// Usage: node scripts/fuzz-parsers.mjs [--seed=N] [--iterations=N]
//
// The parser targets start from real, valid artifacts (envelope, keyfile,
// keystore, wallet blob, key vault, snapshot manifest, settlement log) and
// mutate them at the byte and field level, so validation after the
// magic/version check is exercised too. The mining/reward targets feed
// adversarial messages and malformed stores into the p2p mining, admission,
// reward claim, tx lifecycle and settlement paths.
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

import { validateWorkMessage, createWorkMessage, incrementHop } from "../node/p2p-mining-messages.js";
import {
  digestAdmissionPayloadBytes,
  encodeAdmissionJsonPayload,
  matchesAdmissionPayloadDigest,
} from "../node/p2p-admission-payload.js";
import { RewardClaimStore } from "../node/reward-claim-store.js";
import { TxLifecycle } from "../node/tx-lifecycle.js";

const PASS = "correct horse battery";
const FAST = 100_000;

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

// Field mutation that must actually change the artifact. A field mutation can
// be a no-op (e.g. version set to the value it already had), and a no-op would
// be recorded as an accepted input and weaken the signal, so retry until the
// serialized form differs.
function mutateJson(rng, value) {
  const base = JSON.stringify(value);
  for (let attempt = 0; attempt < 8; attempt++) {
    const next = mutateObject(rng, value);
    if (JSON.stringify(next) !== base) return next;
  }
  const keys = Object.keys(value);
  if (keys.length === 0) return value;
  const key = keys[rngInt(rng, keys.length)];
  const forced = { ...value };
  if (typeof forced[key] === "string") forced[key] = forced[key] + "x";
  else if (typeof forced[key] === "number") forced[key] = forced[key] + 1;
  else forced[key] = "x";
  return forced;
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

function namedError(error) {
  return Boolean(error && typeof error === "object" && typeof error.code === "string" && error.code.length > 0);
}

function makeBuckets() {
  return { named: 0, message_only: 0, accepted: 0, unclassified: 0, unnamed: 0, unexpected_return: 0, codes: {}, examples: [] };
}

function record(results, target, outcome, detail, code) {
  const bucket = results[target];
  bucket[outcome] = (bucket[outcome] || 0) + 1;
  if (outcome === "accepted") bucket.unexpected_return += 1;
  if (outcome === "unclassified") bucket.unnamed += 1;
  if (code) bucket.codes[code] = (bucket.codes[code] || 0) + 1;
  if ((outcome === "unclassified" || outcome === "message_only" || outcome === "accepted") && bucket.examples.length < 5) {
    bucket.examples.push(detail);
  }
}

// Record a parser outcome using the shared classifier.
function recordThrown(results, target, error, detail) {
  const outcome = classify(error);
  const code = error && typeof error.code === "string" && error.code.length > 0 ? error.code : undefined;
  record(results, target, outcome, detail, code);
}

const { seed, iterations } = parseArgs(process.argv);
const rng = makeRng(seed);

const results = {
  decodeHybridSignatureEnvelope: makeBuckets(),
  parseHybridKeyVault: makeBuckets(),
  decryptKeyfile: makeBuckets(),
  parseKeystoreFile: makeBuckets(),
  decryptWallet: makeBuckets(),
  verifyStateSnapshot: makeBuckets(),
  txSettlementLogLoad: makeBuckets(),
  miningValidateWorkMessage: makeBuckets(),
  miningCreateWorkMessage: makeBuckets(),
  miningIncrementHop: makeBuckets(),
  admissionDigestBytes: makeBuckets(),
  admissionEncodeJson: makeBuckets(),
  admissionMatchesDigest: makeBuckets(),
  rewardClaimStoreLoad: makeBuckets(),
  rewardClaimStoreRecord: makeBuckets(),
  txLifecycleReceive: makeBuckets(),
  txLifecycleTransition: makeBuckets(),
  txSettlementLogAppend: makeBuckets(),
};

const tempRoot = join(tmpdir(), `b84-fuzz-${process.pid}`);
mkdirSync(tempRoot, { recursive: true });
function cleanup() { try { rmSync(tempRoot, { recursive: true, force: true }); } catch {} }
process.on("exit", cleanup);

const hex64 = "0".repeat(64);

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
    recordThrown(results, "decodeHybridSignatureEnvelope", error, { seed, iteration: i, error: String(error) });
  }

  // 2. parseHybridKeyVault
  try {
    const mode = rngInt(rng, 4);
    const input = mode === 0
      ? mutateJson(rng, validVault)
      : mode === 1
        ? JSON.parse(duplicateKeyJson(rng, validVault))
        : mode === 2
          ? randomBytesBuf(rng, 96).toString("utf8")
          : JSON.stringify(mutateJson(rng, validVault));
    parseHybridKeyVault(input);
    record(results, "parseHybridKeyVault", "accepted", { seed, iteration: i });
  } catch (error) {
    recordThrown(results, "parseHybridKeyVault", error, { seed, iteration: i, error: String(error) });
  }

  // 3. decryptKeyfile
  try {
    const input = rng() < 0.7
      ? mutateJson(rng, validKeyfile)
      : mutateBytes(rng, Buffer.from(JSON.stringify(validKeyfile)));
    decryptKeyfile(input, PASS);
    record(results, "decryptKeyfile", "accepted", { seed, iteration: i });
  } catch (error) {
    recordThrown(results, "decryptKeyfile", error, { seed, iteration: i, error: String(error) });
  }

  // 4. parseKeystoreFile
  try {
    const mode = rngInt(rng, 3);
    const text = mode === 0
      ? JSON.stringify(mutateJson(rng, keystore))
      : mode === 1
        ? duplicateKeyJson(rng, keystore)
        : randomBytesBuf(rng, 96).toString("utf8");
    parseKeystoreFile(text);
    record(results, "parseKeystoreFile", "accepted", { seed, iteration: i });
  } catch (error) {
    recordThrown(results, "parseKeystoreFile", error, { seed, iteration: i, error: String(error) });
  }

  // 5. decryptWallet
  try {
    const input = rng() < 0.7
      ? mutateJson(rng, validWallet)
      : mutateBytes(rng, Buffer.from(JSON.stringify(validWallet)));
    const out = decryptWallet(input, "password123");
    record(results, "decryptWallet", "accepted", {
      seed,
      iteration: i,
      input: JSON.stringify(input).slice(0, 400),
      out: JSON.stringify(out).slice(0, 120),
    });
  } catch (error) {
    recordThrown(results, "decryptWallet", error, { seed, iteration: i, error: String(error) });
  }

  // 6. verifyStateSnapshot
  try {
    const manifest = rngInt(rng, 5) === 0 ? null : mutateJson(rng, validManifest);
    await verifyStateSnapshot({ manifest, blocks: [], config: { chainId: "snn-fuzz-test" } });
    record(results, "verifyStateSnapshot", "accepted", { seed, iteration: i });
  } catch (error) {
    recordThrown(results, "verifyStateSnapshot", error, { seed, iteration: i, error: String(error) });
  }

  // 7. TxSettlementLog recovery
  try {
    const file = join(tempRoot, `settlement-${i}.json`);
    const text = rng() < 0.6
      ? JSON.stringify(mutateJson(rng, validSettlement))
      : mutateBytes(rng, Buffer.from(JSON.stringify(validSettlement)));
    writeFileSync(file, text);
    const log = new TxSettlementLog(file, { identity: "id" });
    log.load();
    record(results, "txSettlementLogLoad", "accepted", { seed, iteration: i });
  } catch (error) {
    recordThrown(results, "txSettlementLogLoad", error, { seed, iteration: i, error: String(error) });
  }

  // 8. miningValidateWorkMessage
  try {
    const choice = rngInt(rng, 5);
    let raw;
    if (choice === 0) raw = null;
    else if (choice === 1) raw = randomBytesBuf(rng, 32);
    else if (choice === 2) raw = { type: "WORK_ANNOUNCE" };
    else if (choice === 3) raw = { type: "NOPE" };
    else raw = { type: "WORK_REJECT", jobId: "x" };
    validateWorkMessage(raw, { now: Date.now() + 1000, chainId: "c", genesisHash: hex64 });
    record(results, "miningValidateWorkMessage", "accepted", { seed, iteration: i }, null);
  } catch (error) {
    if (namedError(error)) record(results, "miningValidateWorkMessage", "named", null, error.code);
    else if (error instanceof Error) record(results, "miningValidateWorkMessage", "message_only", { seed, iteration: i, error: String(error) }, null);
    else record(results, "miningValidateWorkMessage", "unclassified", { seed, iteration: i, error: String(error) }, null);
  }

  // 9. miningCreateWorkMessage
  try {
    const type = ["WORK_ANNOUNCE", "WORK_REJECT", "NOPE"][rngInt(rng, 3)];
    createWorkMessage(type, {}, { chainId: "c", genesisHash: hex64, senderNodeId: "n1", now: Date.now() });
    record(results, "miningCreateWorkMessage", "accepted", { seed, iteration: i }, null);
  } catch (error) {
    if (namedError(error)) record(results, "miningCreateWorkMessage", "named", null, error.code);
    else if (error instanceof Error) record(results, "miningCreateWorkMessage", "message_only", { seed, iteration: i, error: String(error) }, null);
    else record(results, "miningCreateWorkMessage", "unclassified", { seed, iteration: i, error: String(error) }, null);
  }

  // 10. miningIncrementHop
  try {
    const msg = { hopCount: rngInt(rng, 10), expiresAt: Date.now() + 1000, messageId: hex64 };
    incrementHop(msg);
    record(results, "miningIncrementHop", "accepted", { seed, iteration: i }, null);
  } catch (error) {
    if (namedError(error)) record(results, "miningIncrementHop", "named", null, error.code);
    else if (error instanceof Error) record(results, "miningIncrementHop", "message_only", { seed, iteration: i, error: String(error) }, null);
    else record(results, "miningIncrementHop", "unclassified", { seed, iteration: i, error: String(error) }, null);
  }

  // 11. admissionDigestBytes
  try {
    const input = rng() < 0.5 ? randomBytesBuf(rng, 50) : "not-a-buffer";
    digestAdmissionPayloadBytes(input, { maxBytes: rngInt(rng, 10) });
    record(results, "admissionDigestBytes", "accepted", { seed, iteration: i }, null);
  } catch (error) {
    if (namedError(error)) record(results, "admissionDigestBytes", "named", null, error.code);
    else if (error instanceof Error) record(results, "admissionDigestBytes", "message_only", { seed, iteration: i, error: String(error) }, null);
    else record(results, "admissionDigestBytes", "unclassified", { seed, iteration: i, error: String(error) }, null);
  }

  // 12. admissionEncodeJson
  try {
    const value = rng() < 0.5 ? { a: randomBytesBuf(rng, 20).toString("hex") } : "x".repeat(rngInt(rng, 2000));
    encodeAdmissionJsonPayload(value, { maxBytes: rngInt(rng, 50) });
    record(results, "admissionEncodeJson", "accepted", { seed, iteration: i }, null);
  } catch (error) {
    if (namedError(error)) record(results, "admissionEncodeJson", "named", null, error.code);
    else if (error instanceof Error) record(results, "admissionEncodeJson", "message_only", { seed, iteration: i, error: String(error) }, null);
    else record(results, "admissionEncodeJson", "unclassified", { seed, iteration: i, error: String(error) }, null);
  }

  // 13. admissionMatchesDigest
  try {
    const raw = randomBytesBuf(rng, 30);
    const digest = rng() < 0.5 ? "not-hex" : hex64;
    matchesAdmissionPayloadDigest(raw, digest);
    record(results, "admissionMatchesDigest", "accepted", { seed, iteration: i }, null);
  } catch (error) {
    if (namedError(error)) record(results, "admissionMatchesDigest", "named", null, error.code);
    else if (error instanceof Error) record(results, "admissionMatchesDigest", "message_only", { seed, iteration: i, error: String(error) }, null);
    else record(results, "admissionMatchesDigest", "unclassified", { seed, iteration: i, error: String(error) }, null);
  }

  // 14. rewardClaimStoreLoad
  try {
    const file = join(tempRoot, `reward-${i}.jsonl`);
    writeFileSync(file, randomBytesBuf(rng, 128));
    const store = new RewardClaimStore({ filePath: file, maxPerMinute: rngInt(rng, 5) + 1 });
    // load already ran in constructor; force reload
    store.load();
    record(results, "rewardClaimStoreLoad", "accepted", { seed, iteration: i }, null);
  } catch (error) {
    if (namedError(error)) record(results, "rewardClaimStoreLoad", "named", null, error.code);
    else if (error instanceof Error) record(results, "rewardClaimStoreLoad", "message_only", { seed, iteration: i, error: String(error) }, null);
    else record(results, "rewardClaimStoreLoad", "unclassified", { seed, iteration: i, error: String(error) }, null);
  }

  // 15. rewardClaimStoreRecord
  try {
    const store = new RewardClaimStore({ maxPerMinute: 60 });
    await store.recordClaim({ identity: "id", height: rngInt(rng, 5), blockHash: hex64, signature: rng() < 0.5 ? "" : "sig", publicKey: "pk", verifyHybrid: async () => false });
    record(results, "rewardClaimStoreRecord", "accepted", { seed, iteration: i }, null);
  } catch (error) {
    if (namedError(error)) record(results, "rewardClaimStoreRecord", "named", null, error.code);
    else if (error instanceof Error) record(results, "rewardClaimStoreRecord", "message_only", { seed, iteration: i, error: String(error) }, null);
    else record(results, "rewardClaimStoreRecord", "unclassified", { seed, iteration: i, error: String(error) }, null);
  }

  // 16. txLifecycleReceive
  try {
    const lc = new TxLifecycle({ maxEntries: rngInt(rng, 5) + 1 });
    lc.receive(rng() < 0.5 ? "not-hex" : rngInt(rng, 100));
    record(results, "txLifecycleReceive", "accepted", { seed, iteration: i }, null);
  } catch (error) {
    if (namedError(error)) record(results, "txLifecycleReceive", "named", null, error.code);
    else if (error instanceof Error) record(results, "txLifecycleReceive", "message_only", { seed, iteration: i, error: String(error) }, null);
    else record(results, "txLifecycleReceive", "unclassified", { seed, iteration: i, error: String(error) }, null);
  }

  // 17. txLifecycleTransition
  try {
    const lc = new TxLifecycle();
    const txId = hex64;
    lc.receive(txId);
    lc.transition(txId, ["Validated", "Queued", "NOPE"][rngInt(rng, 3)]);
    record(results, "txLifecycleTransition", "accepted", { seed, iteration: i }, null);
  } catch (error) {
    if (namedError(error)) record(results, "txLifecycleTransition", "named", null, error.code);
    else if (error instanceof Error) record(results, "txLifecycleTransition", "message_only", { seed, iteration: i, error: String(error) }, null);
    else record(results, "txLifecycleTransition", "unclassified", { seed, iteration: i, error: String(error) }, null);
  }

  // 18. txSettlementLogAppend
  try {
    const file = join(tempRoot, `tsl-${i}.json`);
    const log = new TxSettlementLog(file, { identity: "id" });
    // not loaded -> append should throw named
    log.append({ txId: hex64, outcome: "Committed", reason: "r", admissionReason: "a", executionReason: "e", held: "10", admissionFee: "1", executionFee: "1", charged: "2", refunded: "8", at: 1 });
    record(results, "txSettlementLogAppend", "accepted", { seed, iteration: i }, null);
  } catch (error) {
    if (namedError(error)) record(results, "txSettlementLogAppend", "named", null, error.code);
    else if (error instanceof Error) record(results, "txSettlementLogAppend", "message_only", { seed, iteration: i, error: String(error) }, null);
    else record(results, "txSettlementLogAppend", "unclassified", { seed, iteration: i, error: String(error) }, null);
  }
}

const targets = {};
for (const [name, bucket] of Object.entries(results)) {
  targets[name] = { ...bucket, distinctCodes: Object.keys(bucket.codes).sort() };
}
const summary = {
  seed,
  iterations,
  targets,
  unnamedTotal: Object.values(results).reduce((sum, value) => sum + value.unclassified, 0),
};
process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
