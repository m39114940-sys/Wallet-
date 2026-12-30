import { writeFileSync } from "node:fs";
import { createCryptoAbstraction } from "../chain/pqc/crypto-abstraction.js";

const c = createCryptoAbstraction();
const ITERATIONS = 200;
const WARMUP = 20;

function stats(times) {
  const n = times.length;
  const mean = times.reduce((a, b) => a + b, 0) / n;
  const variance = times.reduce((a, b) => a + (b - mean) ** 2, 0) / n;
  const stddev = Math.sqrt(variance);
  return {
    iterations: n,
    meanNs: mean,
    stddevNs: stddev,
    minNs: Math.min(...times),
    maxNs: Math.max(...times),
  };
}

function bench(fn) {
  for (let i = 0; i < WARMUP; i++) fn();
  const times = [];
  for (let i = 0; i < ITERATIONS; i++) {
    const start = process.hrtime.bigint();
    fn();
    const end = process.hrtime.bigint();
    times.push(Number(end - start));
  }
  return stats(times);
}

const fixedRnd = new Uint8Array(32).fill(7);

const groups = [
  { name: "message-zeros", message: new Uint8Array(64).fill(0), seed: new Uint8Array(32).fill(1) },
  { name: "message-ones", message: new Uint8Array(64).fill(0xff), seed: new Uint8Array(32).fill(1) },
  { name: "key-seed-a", message: new Uint8Array(64).fill(0x5a), seed: new Uint8Array(32).fill(1) },
  { name: "key-seed-b", message: new Uint8Array(64).fill(0x5a), seed: new Uint8Array(32).fill(2) },
];

const results = [];
for (const group of groups) {
  const kp = c.keyGen("ml-dsa-65", Uint8Array.from(group.seed));
  const signature = c.sign("ml-dsa-65", kp.privateKey, group.message, { randomness: fixedRnd });
  results.push({
    group: group.name,
    messageByte: group.message[0],
    keySeedByte: group.seed[0],
    sign: bench(() => c.sign("ml-dsa-65", kp.privateKey, group.message, { randomness: fixedRnd })),
    verify: bench(() => c.verify("ml-dsa-65", kp.publicKey, group.message, signature)),
  });
}

const output = {
  generatedAt: new Date().toISOString(),
  nodeVersion: process.version,
  platform: process.platform,
  arch: process.arch,
  algorithm: "ml-dsa-65",
  iterations: ITERATIONS,
  warmup: WARMUP,
  method: "process.hrtime.bigint around createCryptoAbstraction sign/verify",
  results,
  note: "Absence of a measured timing difference is not proof of absence of a side channel.",
};

writeFileSync("evidence/b80-side-channel.json", JSON.stringify(output, null, 2) + "\n");
console.log(JSON.stringify(output, null, 2));
