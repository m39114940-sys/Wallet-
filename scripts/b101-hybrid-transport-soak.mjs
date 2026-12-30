#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { HybridPeerTransport } from "../node/hybrid-mining-transport.js";

async function makeKeys() {
  const { x25519 } = await import("@noble/curves/ed25519.js");
  const sk = x25519.utils.randomSecretKey();
  const pk = x25519.getPublicKey(sk);
  const mlkem = await import("../chain/pqc/mlkem768.js");
  const kem = mlkem.keygen();
  return { keys: { x25519PublicKey: pk, mlkemPublicKey: kem.publicKey }, secret: { x25519SecretKey: sk, mlkemSecretKey: kem.secretKey } };
}

const a = await makeKeys(); const b = await makeKeys();
const ta = new HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret, ratePerSec: 100000, rateBurst: 100000, maxPreviousKeys: 1000 });
const tb = new HybridPeerTransport({ localKeys: b.keys, localSecret: b.secret, ratePerSec: 100000, rateBurst: 100000, maxPreviousKeys: 1000 });
ta.handshake("B", b.keys);
tb.handshake("A", a.keys);

let ok = 0, failCount = 0;
const N = 100;
for (let i = 0; i < N; i++) {
  try {
    const aad = { chainId: "c", jobId: "j".repeat(64), epoch: i, version: 1, type: "job" };
    const pkt = ta.seal("B", `msg-${i}`, aad);
    // rotate every 10 rounds
    if (i % 10 === 9) {
      const nk = await makeKeys();
      tb.rotateKeys(nk.keys, nk.secret, { windowMs: 60000 });
    }
    const opened = tb.open("A", pkt, aad);
    if (new TextDecoder().decode(opened) === `msg-${i}`) ok++;
    else failCount++;
  } catch (e) { failCount++; }
}

const out = {
  generatedAt: new Date().toISOString(),
  rounds: N,
  accepted: ok,
  failed: failCount,
  rssBytes: process.memoryUsage().rss,
  counters: ta.stats().counters,
};
const dir = path.join(process.cwd(), "evidence");
if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, `b101-soak-${Date.now()}.json`);
fs.writeFileSync(file, JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
process.exit(0);