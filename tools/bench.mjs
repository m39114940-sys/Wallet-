import { performance } from "node:perf_hooks";
import { generateHybridKeyPair, signHybrid, verifyHybridSignature } from "../chain/pqc/hybrid-signature.js";

const N = 100;
const kp = generateHybridKeyPair({ enabled: true });
const msg = new Uint8Array(32).fill(7);
const t0 = performance.now();
let env;
for (let i = 0; i < N; i++) env = signHybrid(kp, msg, { enabled: true });
const signOps = (N / ((performance.now() - t0) / 1000)).toFixed(0);
const t1 = performance.now();
for (let i = 0; i < N; i++) verifyHybridSignature(env, kp.ed25519.publicKey, kp.mldsa65.publicKey, { enabled: true });
const verifyOps = (N / ((performance.now() - t1) / 1000)).toFixed(0);
console.log(JSON.stringify({ hybridSignOpsPerSec: signOps, hybridVerifyOpsPerSec: verifyOps, memoryMB: (process.memoryUsage().rss / 1048576).toFixed(1) }, null, 2));
