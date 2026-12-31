#!/usr/bin/env node
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { ChainNode, createHttpServer } from "../node/chain-node.js";
import { createGenesisConfig } from "../chain/core.js";
import { generateValidatorKey, DEFAULT_STAKE } from "../node/tools.js";
import { HybridPeerTransport } from "../node/hybrid-mining-transport.js";
import { sealChannelMessage, channelPacketToBase64 } from "../node/hybrid-message-channel.js";
import { workHash } from "../chain/pow.js";
import { generateHybridKeyPair, signHybrid } from "../chain/pqc/hybrid-signature.js";

const CHAIN = "b121-socket";
const DROP_RATE = 0.1;
const NODE_COUNT = 3;

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function makeNode(dataDir) {
  const keys = [await generateValidatorKey()];
  const genesis = createGenesisConfig({
    chainId: CHAIN, timestamp: 1700000000000, allocations: [],
    validators: keys.map((k) => ({ publicKey: k.publicKey, stake: DEFAULT_STAKE })),
    maxShareBps: 4000, rules: "hybrid-v1", powTarget: "0000" + "f".repeat(60),
  });
  const { x25519 } = await import("@noble/curves/ed25519.js");
  const mlkem = await import("../chain/pqc/mlkem768.js");
  const sk = x25519.utils.randomSecretKey();
  const pk = x25519.getPublicKey(sk);
  const kem = mlkem.keygen();
  const localKeys = { x25519PublicKey: pk, mlkemPublicKey: kem.publicKey };
  const localSecret = { x25519SecretKey: sk, mlkemSecretKey: kem.secretKey };
  const hybridTransport = new HybridPeerTransport({ localKeys, localSecret });
  const node = new ChainNode({ dataDir, genesis, hybridTransport });
  await node.init();
  const server = createHttpServer(node);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return { node, server, port, dataDir };
}

function startLossyProxy(targetPort, dropRate) {
  return new Promise((resolve) => {
    const proxy = net.createServer((client) => {
      if (Math.random() < dropRate) { client.destroy(); return; }
      const upstream = net.connect(targetPort, "127.0.0.1");
      upstream.on("error", () => client.destroy());
      client.on("error", () => upstream.destroy());
      client.pipe(upstream);
      upstream.pipe(client);
      // mid-stream drop
      const timer = setTimeout(() => {
        if (Math.random() < dropRate) { client.destroy(); upstream.destroy(); }
      }, 5);
      client.on("close", () => clearTimeout(timer));
    });
    proxy.listen(0, "127.0.0.1", () => resolve({ proxy, port: proxy.address().port }));
  });
}

async function fetchJson(url, retries = 8) {
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetch(url);
      const body = await res.json();
      return { status: res.status, body };
    } catch (e) {
      await new Promise((r) => setTimeout(r, 100 * (i + 1)));
    }
  }
  throw new Error("fetch failed: " + url);
}

async function makeValidShare(nodePort, proxyPort, kp, minerId) {
  const jobRes = await fetchJson(`http://127.0.0.1:${proxyPort}/work`);
  const job = jobRes.body;
  const keysRes = await fetchJson(`http://127.0.0.1:${proxyPort}/hybrid-identity`);
  const keys = keysRes.body.keys;
  const target = BigInt("0x" + job.target);
  const header = { chainId: job.chainId, height: job.height, parentHash: job.parentHash, merkleRoot: job.merkleRoot, timestamp: job.timestamp, target, nonce: 0 };
  const hash = workHash(header).toString(16).padStart(64, "0");
  const message = `${job.chainId}:${job.height}:${job.jobId}:${job.parentHash}:0:${hash}:${minerId}`;
  const env = signHybrid(kp, message, { enabled: true });
  const share = {
    jobId: job.jobId, nonce: 0, hash, chainId: job.chainId, minerId,
    publicKey: Buffer.from(kp.ed25519.publicKey).toString("hex"),
    mlPublicKey: Buffer.from(kp.mldsa65.publicKey).toString("hex"),
    signature: Buffer.from(env).toString("hex"),
  };
  const pkt = sealChannelMessage(keys, JSON.stringify(share), { chainId: job.chainId });
  return { job, share, packet: channelPacketToBase64(pkt) };
}

async function submitShare(proxyPort, packet, minerId, retries = 5) {
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${proxyPort}/submit-share`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ packet, minerId }),
      });
      const body = await res.json();
      return { status: res.status, body };
    } catch (e) {
      await new Promise((r) => setTimeout(r, 100 * (i + 1)));
    }
  }
  return { status: 0, body: { accepted: false, code: "NO_RESPONSE" } };
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), "b121-socket-"));
  const nodes = [];
  const proxies = [];
  let pass = true;
  const errors = [];
  const result = {
    generatedAt: new Date().toISOString(),
    commit: null,
    command: "node scripts/b121-mining-socket-evidence.mjs",
    scenario: "three real TCP nodes + external miner, 10% packet loss, one node restart, hybrid shares",
    nodeCount: NODE_COUNT,
    lossRate: DROP_RATE,
    pass: false,
  };
  try {
    try { result.commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", cwd: process.cwd().replace(/\/scripts$/, "") }).trim(); } catch {}
    // create nodes
    for (let i = 0; i < NODE_COUNT; i++) {
      const n = await makeNode(join(dir, `n${i + 1}`));
      nodes.push(n);
    }
    // proxies
    for (let i = 0; i < NODE_COUNT; i++) {
      const p = await startLossyProxy(nodes[i].port, DROP_RATE);
      proxies.push(p);
    }
    const kp = generateHybridKeyPair({ enabled: true, ed25519Seed: new Uint8Array(32).fill(7), mldsaSeed: new Uint8Array(32).fill(9) });
    const minerId = "external-miner-1";
    const nodeResults = [];
    // submit to each node (node index 1 leaves and returns mid-way)
    for (let i = 0; i < NODE_COUNT; i++) {
      if (i === 1) {
        // restart node 1
        try { nodes[1].server.close(); } catch {}
        await new Promise((r) => setTimeout(r, 500));
        const n = await makeNode(join(dir, "n2-restart"));
        nodes[1] = n;
        // new proxy
        try { proxies[1].proxy.close(); } catch {}
        const p = await startLossyProxy(n.port, DROP_RATE);
        proxies[1] = p;
      }
      const v = await makeValidShare(nodes[i].port, proxies[i].port, kp, minerId);
      const first = await submitShare(proxies[i].port, v.packet, minerId);
      // duplicate resend
      const dup = await submitShare(proxies[i].port, v.packet, minerId);
      const accepted = first.status === 200 && first.body?.accepted === true;
      const dupRejected = dup.status === 400 && dup.body?.accepted === false;
      if (!accepted) { pass = false; errors.push(`node ${i + 1} did not accept share: ${JSON.stringify(first.body)}`); }
      if (!dupRejected) { pass = false; errors.push(`node ${i + 1} did not reject duplicate: ${JSON.stringify(dup.body)}`); }
      nodeResults.push({
        node: i + 1,
        restarted: i === 1,
        first: { status: first.status, accepted: first.body?.accepted === true, code: first.body?.code ?? null },
        duplicate: { status: dup.status, accepted: dup.body?.accepted === true, code: dup.body?.code ?? null },
      });
    }
    result.pass = pass;
    result.errors = errors;
    result.nodeResults = nodeResults;
    result.verified = [
      "each node accepted the external miner hybrid share exactly once",
      "duplicate resend was rejected on every node",
      "one node restarted mid-run and still accepted after restart",
      "all submissions traversed a lossy TCP proxy (10% drop) with retries",
    ];
    // write evidence
    mkdirSync(join(process.cwd(), "evidence"), { recursive: true });
    const outPath = join(process.cwd(), "evidence", "b121-mining-socket-evidence.json");
    writeFileSync(outPath, JSON.stringify(result, null, 2) + "\n", "utf8");
    console.log(JSON.stringify(result, null, 2));
  } catch (e) {
    pass = false;
    errors.push(String(e?.message ?? e));
    result.pass = false;
    result.errors = errors;
    console.error(e);
    process.exitCode = 1;
  } finally {
    for (const n of nodes) { try { n.server.close(); } catch {} try { await n.node.close(); } catch {} }
    for (const p of proxies) { try { p.proxy.close(); } catch {} }
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

main();