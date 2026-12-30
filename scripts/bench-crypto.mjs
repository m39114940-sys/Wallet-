#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { createCryptoAbstraction } from "../chain/pqc/crypto-abstraction.js";

const crypto = createCryptoAbstraction();
const RUNS = 5;
const ITERATIONS = 20;
const msg = new Uint8Array(64).fill(7);

function time(fn) {
  const start = performance.now();
  const out = fn();
  const ms = performance.now() - start;
  return { ms, out };
}

function measure(fn) {
  const times = [];
  for (let i = 0; i < ITERATIONS; i++) {
    times.push(time(fn).ms);
  }
  const avg = times.reduce((x, y) => x + y, 0) / times.length;
  return { avg_ms: avg, min_ms: Math.min(...times), max_ms: Math.max(...times) };
}

function multiRun(fn) {
  const runs = [];
  for (let r = 0; r < RUNS; r++) runs.push(measure(fn).avg_ms);
  const avg = runs.reduce((x, y) => x + y, 0) / runs.length;
  return { avg_ms: avg, min_run_ms: Math.min(...runs), max_run_ms: Math.max(...runs), runs_ms: runs };
}

// Ed25519
const edSeed = new Uint8Array(32).fill(1);
const edKp = crypto.keyGen("ed25519", edSeed);
let edSig;
const edKeyGen = multiRun(() => crypto.keyGen("ed25519", edSeed));
const edSign = multiRun(() => { const s = crypto.sign("ed25519", edKp.privateKey, msg); edSig = s; return s; });
const edVerify = multiRun(() => crypto.verify("ed25519", edKp.publicKey, msg, edSig));

// ML-DSA-65
const mlSeed = new Uint8Array(32).fill(2);
const mlKp = crypto.keyGen("ml-dsa-65", mlSeed);
let mlSig;
const mlKeyGen = multiRun(() => crypto.keyGen("ml-dsa-65", mlSeed));
const mlSign = multiRun(() => { const s = crypto.sign("ml-dsa-65", mlKp.privateKey, msg); mlSig = s; return s; });
const mlVerify = multiRun(() => crypto.verify("ml-dsa-65", mlKp.publicKey, msg, mlSig));

// ML-KEM-768
const kemSeed = new Uint8Array(64).fill(3);
const kemKp = crypto.keyGen("ml-kem-768", kemSeed);
let ct, ss;
const kemKeyGen = multiRun(() => crypto.keyGen("ml-kem-768", kemSeed));
const kemEncaps = multiRun(() => { const r = crypto.kemEncaps("ml-kem-768", kemKp.publicKey); ct = r.cipherText; ss = r.sharedSecret; return r; });
const kemDecaps = multiRun(() => crypto.kemDecaps("ml-kem-768", ct, kemKp.privateKey));

const result = {
  generatedAt: new Date().toISOString(),
  runs: RUNS,
  iterations: ITERATIONS,
  messageBytes: msg.length,
  ed25519: {
    keyGen: edKeyGen,
    sign: edSign,
    verify: edVerify,
  },
  ml_dsa_65: {
    keyGen: mlKeyGen,
    sign: mlSign,
    verify: mlVerify,
  },
  ml_kem_768: {
    keyGen: kemKeyGen,
    encaps: kemEncaps,
    decaps: kemDecaps,
  },
};

mkdirSync("evidence", { recursive: true });
writeFileSync(join("evidence", "b74-crypto-bench.json"), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
