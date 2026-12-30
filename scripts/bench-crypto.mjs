#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { createCryptoAbstraction } from "../chain/pqc/crypto-abstraction.js";

const crypto = createCryptoAbstraction();
const iterations = 20;
const msg = new Uint8Array(64).fill(7);

function time(fn) {
  const start = performance.now();
  const out = fn();
  const ms = performance.now() - start;
  return { ms, out };
}

// Ed25519
const edSeed = new Uint8Array(32).fill(1);
const edKp = crypto.keyGen("ed25519", edSeed);
const edSignTimes = [];
const edVerifyTimes = [];
let edSig;
for (let i = 0; i < iterations; i++) {
  const r = time(() => crypto.sign("ed25519", edKp.privateKey, msg));
  edSignTimes.push(r.ms);
  edSig = r.out;
}
for (let i = 0; i < iterations; i++) {
  const r = time(() => crypto.verify("ed25519", edKp.publicKey, msg, edSig));
  edVerifyTimes.push(r.ms);
}

// ML-DSA-65
const mlSeed = new Uint8Array(32).fill(2);
const mlKp = crypto.keyGen("ml-dsa-65", mlSeed);
const mlSignTimes = [];
const mlVerifyTimes = [];
let mlSig;
for (let i = 0; i < iterations; i++) {
  const r = time(() => crypto.sign("ml-dsa-65", mlKp.privateKey, msg));
  mlSignTimes.push(r.ms);
  mlSig = r.out;
}
for (let i = 0; i < iterations; i++) {
  const r = time(() => crypto.verify("ml-dsa-65", mlKp.publicKey, msg, mlSig));
  mlVerifyTimes.push(r.ms);
}

// ML-KEM-768
const kemKp = crypto.keyGen("ml-kem-768", new Uint8Array(64).fill(3));
const encTimes = [];
const decTimes = [];
let ct, ss;
for (let i = 0; i < iterations; i++) {
  const r = time(() => crypto.kemEncaps("ml-kem-768", kemKp.publicKey));
  encTimes.push(r.ms);
  ct = r.out.cipherText; ss = r.out.sharedSecret;
}
for (let i = 0; i < iterations; i++) {
  const r = time(() => crypto.kemDecaps("ml-kem-768", ct, kemKp.privateKey));
  decTimes.push(r.ms);
}

const avg = (a) => a.reduce((x,y)=>x+y,0)/a.length;
const result = {
  generatedAt: new Date().toISOString(),
  iterations,
  ed25519: { sign_ms_avg: avg(edSignTimes), verify_ms_avg: avg(edVerifyTimes) },
  ml_dsa_65: { sign_ms_avg: avg(mlSignTimes), verify_ms_avg: avg(mlVerifyTimes) },
  ml_kem_768: { encaps_ms_avg: avg(encTimes), decaps_ms_avg: avg(decTimes) },
};
mkdirSync("evidence", { recursive: true });
writeFileSync(join("evidence", "b73-crypto-bench.json"), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
