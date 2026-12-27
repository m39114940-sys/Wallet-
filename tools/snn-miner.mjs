#!/usr/bin/env node
// Headless open miner for SmartNode Network. No central server: connects only
// to peers the user supplies via --peers.
import { parseArgs } from "node:util";
import { readFileSync, writeFileSync } from "node:fs";
import { generateMinerKey, exportIdentity, loadMinerIdentity } from "../mining/identity.js";
import { PeerPool } from "../mining/peer-pool.js";
import { sealChannelMessage, channelPacketToBase64 } from "../node/hybrid-message-channel.js";
import { MiningSession } from "../mining/session.js";
import { createResourceGuard } from "../mining/resource-guard.js";
import { MiningWorkerSupervisor, PhoneResourcePolicy } from "../node/phone-resource-supervisor.js";
import { readFileSync as _rf, writeFileSync as _wf, existsSync as _ex } from "node:fs";

const { values } = parseArgs({
  options: {
    key: { type: "string" },
    generateKey: { type: "boolean", default: false },
    peers: { type: "string", default: "" },
    maxDifficulty: { type: "string" },
    threads: { type: "string", default: "1" },
    maxCpuShare: { type: "string", default: "0.5" },
    minBattery: { type: "string", default: "0.2" },
    maxTemp: { type: "string", default: "hot" },
    checkpoint: { type: "string", default: "miner-checkpoint.json" },
    resume: { type: "boolean", default: false },
    statsIntervalMs: { type: "string", default: "5000" },
    once: { type: "boolean", default: false },
    requireSealed: { type: "boolean", default: false },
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

  const { x25519 } = await import("@noble/curves/ed25519.js");
  const mlkem = await import("../chain/pqc/mlkem768.js");
  const _sk = x25519.utils.randomSecretKey();
  const _pk = x25519.getPublicKey(_sk);
  const _kem = mlkem.keygen();
  const hybridKeys = { x25519PublicKey: _pk, mlkemPublicKey: _kem.publicKey };
  const hybridSecret = { x25519SecretKey: _sk, mlkemSecretKey: _kem.secretKey };

  const peers = values.peers ? values.peers.split(",").map((s) => s.trim()).filter(Boolean) : [];
  const pool = new PeerPool({ peers, chainId: null, genesisHash: null, fetchWorkFn: async (peer) => {
    const base = peer.replace(/\/$/, "");
    const res = await fetch(base + "/work");
    if (!res.ok) throw new Error(`work fetch ${res.status}`);
    return res.json();
  } });
  const policy = new PhoneResourcePolicy({
    maxCpuShare: Number(values.maxCpuShare) || 0.5,
    minBatteryLevel: Number(values.minBattery) || 0.2,
    thermalStopState: values.maxTemp || "hot",
    maxWorkers: Number(values.threads) || 1,
  });
  const supervisor = new MiningWorkerSupervisor({ policy, maxWorkers: Number(values.threads) || 1 });

  // Resume from checkpoint if requested.
  let checkpoint = null;
  if (values.resume && _ex(values.checkpoint)) {
    try { checkpoint = JSON.parse(_rf(values.checkpoint, "utf8")); } catch {}
  }
  if (checkpoint) {
    console.error(JSON.stringify({ event: "resume", checkpoint }));
  }

  const guard = createResourceGuard({ production: false, maxWorkers: Number(values.threads) || 1 });
  const session = new MiningSession({
    identity,
    peerPool: pool,
    resourceGuard: guard,
    maxDifficulty: values.maxDifficulty ? Number(values.maxDifficulty) : null,
    threads: Number(values.threads) || 1,
    submitShare: async (share) => {
      const peers = values.peers ? values.peers.split(",").map((s) => s.trim()).filter(Boolean) : [];
      if (peers.length === 0) {
        console.log(JSON.stringify({ event: "share", share }));
        return { ok: false, reason: "no-peers" };
      }
      let lastError = null;
      for (const peer of peers) {
        for (let attempt = 0; attempt < 3; attempt++) {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 5000);
          try {
            // fetch recipient hybrid keys
            let recipientKeys = null;
            try {
              const idRes = await fetch(peer.replace(/\/$/, "") + "/hybrid-identity", { signal: controller.signal });
              const idJson = await idRes.json();
              recipientKeys = idJson.keys;
            } catch {}
            let bodyToSend = share;
            if (recipientKeys) {
              const pkt = sealChannelMessage(recipientKeys, JSON.stringify(share), { chainId: share.chainId ?? null });
              bodyToSend = { packet: channelPacketToBase64(pkt), minerId: share.minerId ?? null };
            }
            const res = await fetch(peer.replace(/\/$/, "") + "/submit-share", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(bodyToSend),
              signal: controller.signal,
            });
            clearTimeout(timer);
            let body = {};
            try { body = await res.json(); } catch {}
            if (res.ok && body && body.accepted === true) {
              console.log(JSON.stringify({ event: "share-accepted", peer, share }));
              return { ok: true, peer, body };
            }
            if (res.status >= 400 && res.status < 500) {
              console.log(JSON.stringify({ event: "share-rejected", peer, status: res.status, body }));
              return { ok: false, reason: "rejected", status: res.status, body };
            }
            lastError = new Error(`HTTP ${res.status}`);
          } catch (err) {
            clearTimeout(timer);
            lastError = err;
          }
          await new Promise((r) => setTimeout(r, 200 * Math.pow(2, attempt)));
        }
      }
      console.log(JSON.stringify({ event: "share-unsent", error: lastError?.message ?? String(lastError) }));
      return { ok: false, reason: "unsent", error: lastError?.message ?? String(lastError) };
    },
    onShare: (share) => console.log(JSON.stringify({ event: "found", share })),
  });

  const statsTimer = setInterval(() => {
    console.log(JSON.stringify({ event: "stats", stats: session.stats, resources: guard.allowedWorkers() }));
  }, Number(values.statsIntervalMs) || 5000);

  const writeCheckpoint = (cp) => {
    try { _wf(values.checkpoint, JSON.stringify(cp, null, 2)); } catch {}
  };

  const run = async () => {
    while (true) {
      if (values.once && session.stats.shares > 0) break;
      // Resource guard check before each attempt.
      try {
        const evaluation = policy.evaluate(supervisor.resourceAdapter ? supervisor.resourceAdapter.read() : {}, supervisor.status().activeWorkers);
        if (!evaluation.ok) {
          const cp = {
            jobId: checkpoint?.jobId ?? null,
            height: checkpoint?.height ?? null,
            templateHash: checkpoint?.templateHash ?? null,
            nonceRange: checkpoint?.nonceRange ?? { start: 0, count: 0, consumed: 0 },
            adapterSnapshot: evaluation,
            createdAt: Date.now(),
          };
          writeCheckpoint(cp);
          console.error(JSON.stringify({ event: "paused", reason: evaluation.reason, checkpoint: cp }));
          await new Promise((r) => setTimeout(r, 1000));
          continue;
        }
      } catch (err) {
        console.error(JSON.stringify({ event: "resource-error", message: err?.message ?? String(err) }));
      }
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
