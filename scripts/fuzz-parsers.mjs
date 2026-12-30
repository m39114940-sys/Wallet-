#!/usr/bin/env node
// Deterministic fuzzer for critical parsers and mining/reward paths.
// Usage: node scripts/fuzz-parsers.mjs [--seed=N] [--iterations=N]
import { Buffer } from "node:buffer";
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

import { validateWorkMessage, createWorkMessage, incrementHop } from "../node/p2p-mining-messages.js";
import { digestAdmissionPayloadBytes, encodeAdmissionJsonPayload, matchesAdmissionPayloadDigest } from "../node/p2p-admission-payload.js";
import { RewardClaimStore } from "../node/reward-claim-store.js";
import { TxLifecycle } from "../node/tx-lifecycle.js";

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
  if ((outcome === "unclassified" || outcome === "message_only") && bucket.examples.length < 5) {
    bucket.examples.push(detail);
  }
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

const validEnvelopeBase = Buffer.from("SNNV", "ascii");
const hex64 = "0".repeat(64);

for (let i = 0; i < iterations; i++) {
  // 1. decodeHybridSignatureEnvelope
  try {
    const input = rng() < 0.5 ? randomBytesBuf(rng, 128) : mutateBytes(rng, validEnvelopeBase);
    decodeHybridSignatureEnvelope(input);
    record(results, "decodeHybridSignatureEnvelope", "accepted", { seed, iteration: i }, null);
  } catch (error) {
    if (namedError(error)) record(results, "decodeHybridSignatureEnvelope", "named", null, error.code);
    else if (error instanceof Error) record(results, "decodeHybridSignatureEnvelope", "message_only", { seed, iteration: i, error: String(error) }, null);
    else record(results, "decodeHybridSignatureEnvelope", "unclassified", { seed, iteration: i, error: String(error) }, null);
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
    record(results, "parseHybridKeyVault", "accepted", { seed, iteration: i }, null);
  } catch (error) {
    if (namedError(error)) record(results, "parseHybridKeyVault", "named", null, error.code);
    else if (error instanceof Error) record(results, "parseHybridKeyVault", "message_only", { seed, iteration: i, error: String(error) }, null);
    else record(results, "parseHybridKeyVault", "unclassified", { seed, iteration: i, error: String(error) }, null);
  }

  // 3. decryptKeyfile
  try {
    decryptKeyfile(randomBytesBuf(rng, 64), "passphrase");
    record(results, "decryptKeyfile", "accepted", { seed, iteration: i }, null);
  } catch (error) {
    if (namedError(error)) record(results, "decryptKeyfile", "named", null, error.code);
    else if (error instanceof Error) record(results, "decryptKeyfile", "message_only", { seed, iteration: i, error: String(error) }, null);
    else record(results, "decryptKeyfile", "unclassified", { seed, iteration: i, error: String(error) }, null);
  }

  // 4. parseKeystoreFile
  try {
    const text = rng() < 0.5 ? randomBytesBuf(rng, 64).toString("utf8") : "{}";
    parseKeystoreFile(text);
    record(results, "parseKeystoreFile", "accepted", { seed, iteration: i }, null);
  } catch (error) {
    if (namedError(error)) record(results, "parseKeystoreFile", "named", null, error.code);
    else if (error instanceof Error) record(results, "parseKeystoreFile", "message_only", { seed, iteration: i, error: String(error) }, null);
    else record(results, "parseKeystoreFile", "unclassified", { seed, iteration: i, error: String(error) }, null);
  }

  // 5. decryptWallet
  try {
    decryptWallet(randomBytesBuf(rng, 64), "password");
    record(results, "decryptWallet", "accepted", { seed, iteration: i }, null);
  } catch (error) {
    if (namedError(error)) record(results, "decryptWallet", "named", null, error.code);
    else if (error instanceof Error) record(results, "decryptWallet", "message_only", { seed, iteration: i, error: String(error) }, null);
    else record(results, "decryptWallet", "unclassified", { seed, iteration: i, error: String(error) }, null);
  }

  // 6. verifyStateSnapshot
  try {
    const manifest = rng() < 0.5 ? null : { format: "x", version: rngInt(rng, 3) };
    await verifyStateSnapshot({ manifest, blocks: [], config: { chainId: "x" } });
    record(results, "verifyStateSnapshot", "accepted", { seed, iteration: i }, null);
  } catch (error) {
    if (namedError(error)) record(results, "verifyStateSnapshot", "named", null, error.code);
    else if (error instanceof Error) record(results, "verifyStateSnapshot", "message_only", { seed, iteration: i, error: String(error) }, null);
    else record(results, "verifyStateSnapshot", "unclassified", { seed, iteration: i, error: String(error) }, null);
  }

  // 7. TxSettlementLog recovery
  try {
    const file = join(tempRoot, `settlement-${i}.json`);
    writeFileSync(file, randomBytesBuf(rng, 256));
    const log = new TxSettlementLog(file, { identity: "id" });
    log.load();
    record(results, "txSettlementLogLoad", "accepted", { seed, iteration: i }, null);
  } catch (error) {
    if (namedError(error)) record(results, "txSettlementLogLoad", "named", null, error.code);
    else if (error instanceof Error) record(results, "txSettlementLogLoad", "message_only", { seed, iteration: i, error: String(error) }, null);
    else record(results, "txSettlementLogLoad", "unclassified", { seed, iteration: i, error: String(error) }, null);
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

const summary = {
  seed,
  iterations,
  targets: results,
  unnamedTotal: Object.values(results).reduce((sum, value) => sum + value.unclassified, 0),
};
process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
