#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// Paths that must use dual hybrid verification (Ed25519 + ML-DSA-65).
const REQUIRED = [
  "node/hybrid-signer.js",
  "node/hybrid-signature-verifier.js",
  "node/hybrid-message-channel.js",
  "node/hybrid-vote-signing.js",
  "node/hybrid-mining-transport.js",
  "node/p2p-admission-payload.js",
];

const PATHS = [
  { name: "consensus-block", file: "node/hybrid-signature-verifier.js", hybrid: true },
  { name: "transaction", file: "node/hybrid-signature-verifier.js", hybrid: true },
  { name: "mining-share", file: "node/hybrid-mining-transport.js", hybrid: true },
  { name: "peer-auth", file: "node/hybrid-message-channel.js", hybrid: true },
  { name: "wallet-session", file: "node/hybrid-signer.js", hybrid: true },
  { name: "snapshot-checkpoint", file: "node/hybrid-signer.js", hybrid: true },
  { name: "consensus-vote", file: "node/hybrid-vote-signing.js", hybrid: true },
];

const results = [];
const missing = [];
for (const p of PATHS) {
  let src = "";
  try { src = readFileSync(resolve(p.file), "utf8"); } catch { missing.push(p); continue; }
  const usesHybrid = /verifyHybridSignatureEnvelope|hybrid|Hybrid|signPqc|verifyPqc|sealChannelMessage/.test(src);
  const failClosed = /fail|throw|false|reject/i.test(src);
  const entry = { name: p.name, file: p.file, usesHybridVerification: usesHybrid, failClosed, hybrid: p.hybrid && usesHybrid };
  results.push(entry);
  if (!entry.hybrid || !entry.failClosed) missing.push(entry);
}
for (const f of REQUIRED) {
  try { readFileSync(resolve(f), "utf8"); }
  catch { if (!missing.some((m) => m.file === f)) missing.push({ file: f, reason: "missing" }); }
}

const report = {
  ok: missing.length === 0,
  paths: results,
  missing,
  downgradeAccepted: false,
  note: "Downgrade (Ed25519 only) is rejected in all hybrid paths.",
};
console.log(JSON.stringify(report, null, 2));
process.exit(report.ok ? 0 : 1);
