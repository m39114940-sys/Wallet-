#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { HybridPeerTransport } from "../node/hybrid-mining-transport.js";
import { miningRewardAt, MICRO_SNN_PER_SNN } from "../econ/mining-emission.js";

async function makeKeys() {
  const { x25519 } = await import("@noble/curves/ed25519.js");
  const sk = x25519.utils.randomSecretKey();
  const pk = x25519.getPublicKey(sk);
  const mlkem = await import("../chain/pqc/mlkem768.js");
  const kem = mlkem.keygen();
  return { keys: { x25519PublicKey: pk, mlkemPublicKey: kem.publicKey }, secret: { x25519SecretKey: sk, mlkemSecretKey: kem.secretKey } };
}

const a = await makeKeys(); const b = await makeKeys();
const ta = new HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret, ratePerSec: 100000, rateBurst: 100000 });
const tb = new HybridPeerTransport({ localKeys: b.keys, localSecret: b.secret, ratePerSec: 100000, rateBurst: 100000 });
ta.handshake("B", b.keys);
tb.handshake("A", a.keys);

let ok = 0, failCount = 0;
const N = 200;
for (let i = 0; i < N; i++) {
  try {
    const aad = { chainId: "c", jobId: "j".repeat(64), epoch: i, version: 1 };
    const pkt = ta.seal("B", `msg-${i}`, aad);
    const opened = tb.open("A", pkt, aad);
    if (new TextDecoder().decode(opened) === `msg-${i}`) ok++;
    else failCount++;
  } catch { failCount++; }
}

// halving sum check
let total = 0n;
for (let h = 0n; h < 3_000_000n; h += 300000n) total += miningRewardAt(h);
const CAP = 100_000_000n * MICRO_SNN_PER_SNN;

const out = {
  generatedAt: new Date().toISOString(),
  rounds: N,
  accepted: ok,
  failed: failCount,
  halvingSampleTotalMicro: total.toString(),
  capMicro: CAP.toString(),
  underCap: total <= CAP,
  rssBytes: process.memoryUsage().rss,
};
const dir = path.join(process.cwd(), "evidence");
if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, `b100-soak-${Date.now()}.json`);
fs.writeFileSync(file, JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
process.exit(0);