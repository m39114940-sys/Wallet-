#!/usr/bin/env node
// Headless open miner for SmartNode Network. No central server: connects only
// to peers the user supplies via --peers.
import { parseArgs } from "node:util";
import { readFileSync, writeFileSync } from "node:fs";
import { generateMinerKey, exportIdentity, loadMinerIdentity } from "../mining/identity.js";
import { PeerPool } from "../mining/peer-pool.js";
import { MiningSession } from "../mining/session.js";
import { createResourceGuard } from "../mining/resource-guard.js";

const { values } = parseArgs({
  options: {
    key: { type: "string" },
    generateKey: { type: "boolean", default: false },
    peers: { type: "string", default: "" },
    maxDifficulty: { type: "string" },
    threads: { type: "string", default: "1" },
    maxCpuShare: { type: "string", default: "0.5" },
    minBattery: { type: "string", default: "0.2" },
    statsIntervalMs: { type: "string", default: "5000" },
    once: { type: "boolean", default: false },
  },
  allowPositionals: false,
});

async function main() {
  let identity;
  if (values.key) {
    const raw = readFileSync(values.key, "utf8").trim();
    // key file may be hex seed or JSON export
    let derHex = raw;
    try {
      const parsed = JSON.parse(raw);
      derHex = parsed.privateKeyDerHex ?? parsed.seedHex ?? raw;
    } catch {}
    identity = await loadMinerIdentity({ privateKeyDerHex: derHex });
    if (!identity.publicKey) {
      // cannot derive pubkey; generate not allowed; leave null
    }
  } else {
    identity = await generateMinerKey();
    const out = values.generateKey ? (values.key ?? "miner-key.json") : null;
    if (out) {
      writeFileSync(out, JSON.stringify(exportIdentity(identity), null, 2));
      console.error(`[snn-miner] generated key -> ${out}`);
    }
  }

  const peers = values.peers ? values.peers.split(",").map((s) => s.trim()).filter(Boolean) : [];
  const pool = new PeerPool({ peers, chainId: null, genesisHash: null });
  const guard = createResourceGuard({ production: false, maxWorkers: Number(values.threads) || 1 });
  const session = new MiningSession({
    identity,
    peerPool: pool,
    resourceGuard: guard,
    maxDifficulty: values.maxDifficulty ? Number(values.maxDifficulty) : null,
    threads: Number(values.threads) || 1,
    submitShare: async (share) => {
      // submit to first available peer via fetch if possible
      console.log(JSON.stringify({ event: "share", share }));
      return { ok: true };
    },
    onShare: (share) => console.log(JSON.stringify({ event: "found", share })),
  });

  const statsTimer = setInterval(() => {
    console.log(JSON.stringify({ event: "stats", stats: session.stats, resources: guard.allowedWorkers() }));
  }, Number(values.statsIntervalMs) || 5000);

  const run = async () => {
    while (true) {
      if (values.once && session.stats.shares > 0) break;
      try {
        await session.runOnce();
      } catch (err) {
        console.error(JSON.stringify({ event: "error", message: err?.message ?? String(err) }));
      }
      if (values.once) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
  };

  process.on("SIGINT", () => { clearInterval(statsTimer); session.stop(); process.exit(0); });
  await run();
  clearInterval(statsTimer);
}

main().catch((err) => { console.error(err); process.exit(1); });
