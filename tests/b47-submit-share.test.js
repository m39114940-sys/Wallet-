import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode, createHttpServer } from "../node/chain-node.js";
import { createGenesisConfig } from "../chain/core.js";
import { generateValidatorKey, DEFAULT_STAKE } from "../node/tools.js";
import { HybridPeerTransport } from "../node/hybrid-mining-transport.js";
import { sealChannelMessage, channelPacketToBase64 } from "../node/hybrid-message-channel.js";

async function makeServer(dataDir, genesis) {
  if (!genesis) {
    const { generateValidatorKey, DEFAULT_STAKE } = await import("../node/tools.js");
    const { createGenesisConfig } = await import("../chain/core.js");
    const keys = [];
    for (let i = 0; i < 2; i++) keys.push(await generateValidatorKey());
    genesis = createGenesisConfig({ chainId: "b47-test", timestamp: 1700000000000, allocations: [], validators: keys.map(k => ({ publicKey: k.publicKey, stake: DEFAULT_STAKE })), maxShareBps: 4000, rules: "hybrid-v1", powTarget: "0000" + "f".repeat(60) });
  }
  const { x25519 } = await import("@noble/curves/ed25519.js");
  const mlkem = await import("../chain/pqc/mlkem768.js");
  const sk = x25519.utils.randomSecretKey();
  const pk = x25519.getPublicKey(sk);
  const kem = mlkem.keygen();
  const localKeys = { x25519PublicKey: pk, mlkemPublicKey: kem.publicKey };
  const localSecret = { x25519SecretKey: sk, mlkemSecretKey: kem.secretKey };
  const hybridTransport = new HybridPeerTransport({ localKeys, localSecret, dataDir });
  const node = new ChainNode({ dataDir, genesis, hybridTransport });
  await node.init();
  const server = createHttpServer(node);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return { server, node, port, dataDir };
}

async function closeServer(ctx) {
  await new Promise((resolve) => ctx.server.close(resolve));
  try { await ctx.node.close(); } catch {}
}

async function makeValidShare(port) {
  const job = await (await fetch(`http://127.0.0.1:${port}/work`)).json();
  const { keys } = await (await fetch(`http://127.0.0.1:${port}/hybrid-identity`)).json();
  const { workHash } = await import("../chain/pow.js");
  const { generateHybridKeyPair, signHybrid } = await import("../chain/pqc/hybrid-signature.js");
  const target = BigInt("0x" + job.target);
  const header = { chainId: job.chainId, height: job.height, parentHash: job.parentHash, merkleRoot: job.merkleRoot, timestamp: job.timestamp, target, nonce: 0 };
  const hash = workHash(header).toString(16).padStart(64, "0");
  const kp = generateHybridKeyPair({ enabled: true, ed25519Seed: new Uint8Array(32).fill(7), mldsaSeed: new Uint8Array(32).fill(9) });
  const minerId = "miner1";
  const message = `${job.chainId}:${job.height}:${job.jobId}:${job.parentHash}:0:${hash}:${minerId}`;
  const env = signHybrid(kp, message, { enabled: true });
  const share = {
    jobId: job.jobId, nonce: 0, hash, chainId: job.chainId, minerId,
    publicKey: Buffer.from(kp.ed25519.publicKey).toString("hex"),
    mlPublicKey: Buffer.from(kp.mldsa65.publicKey).toString("hex"),
    signature: Buffer.from(env).toString("hex"),
  };
  const pkt = sealChannelMessage(keys, JSON.stringify(share), { chainId: job.chainId });
  return { job, share, packet: channelPacketToBase64(pkt), kp, message };
}

test("B47 share: valid sealed share accepted and credited once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "b47ss-"));
  const ctx = await makeServer(dir);
  try {
    const { packet } = await makeValidShare(ctx.port);
    const res = await fetch(`http://127.0.0.1:${ctx.port}/submit-share`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ packet, minerId: "miner1" }) });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.accepted, true);
    const stats = ctx.node.p2pStats();
    assert.equal(stats.acceptedShares, 1);
    assert.equal(stats.credited, 1);
  } finally {
    await closeServer(ctx);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B47 share: duplicate share rejected", async () => {
  const dir = mkdtempSync(join(tmpdir(), "b47ss-"));
  const ctx = await makeServer(dir);
  try {
    const { packet } = await makeValidShare(ctx.port);
    await fetch(`http://127.0.0.1:${ctx.port}/submit-share`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ packet, minerId: "miner1" }) });
    const res = await fetch(`http://127.0.0.1:${ctx.port}/submit-share`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ packet, minerId: "miner1" }) });
    const body = await res.json();
    assert.equal(res.status, 400);
    assert.equal(body.code, "DUPLICATE_SHARE");
  } finally {
    await closeServer(ctx);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B47 share: nonce out of range rejected", async () => {
  const dir = mkdtempSync(join(tmpdir(), "b47ss-"));
  const ctx = await makeServer(dir);
  try {
    const job = await (await fetch(`http://127.0.0.1:${ctx.port}/work`)).json();
    const { keys } = await (await fetch(`http://127.0.0.1:${ctx.port}/hybrid-identity`)).json();
    const share = { jobId: job.jobId, nonce: 99999999, hash: "0".repeat(64), chainId: job.chainId, minerId: "miner1", publicKey: "abc", signature: "sig" };
    const pkt = sealChannelMessage(keys, JSON.stringify(share), { chainId: job.chainId });
    const res = await fetch(`http://127.0.0.1:${ctx.port}/submit-share`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ packet: channelPacketToBase64(pkt), minerId: "miner1" }) });
    const body = await res.json();
    assert.equal(res.status, 400);
    assert.equal(body.code, "SHARE_NONCE_OUT_OF_RANGE");
  } finally {
    await closeServer(ctx);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B47 share: bad PoW rejected", async () => {
  const dir = mkdtempSync(join(tmpdir(), "b47ss-"));
  const ctx = await makeServer(dir);
  try {
    const job = await (await fetch(`http://127.0.0.1:${ctx.port}/work`)).json();
    const { keys } = await (await fetch(`http://127.0.0.1:${ctx.port}/hybrid-identity`)).json();
    const share = { jobId: job.jobId, nonce: 0, hash: "0".repeat(64), chainId: job.chainId, minerId: "miner1", publicKey: "abc", signature: "sig" };
    const pkt = sealChannelMessage(keys, JSON.stringify(share), { chainId: job.chainId });
    const res = await fetch(`http://127.0.0.1:${ctx.port}/submit-share`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ packet: channelPacketToBase64(pkt), minerId: "miner1" }) });
    const body = await res.json();
    assert.equal(res.status, 400);
    assert.equal(body.code, "SHARE_POW_INVALID");
  } finally {
    await closeServer(ctx);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B47 share: unsealed share rejected in hybrid mode", async () => {
  const dir = mkdtempSync(join(tmpdir(), "b47ss-"));
  const ctx = await makeServer(dir);
  try {
    const job = await (await fetch(`http://127.0.0.1:${ctx.port}/work`)).json();
    const share = { jobId: job.jobId, nonce: 0, hash: "0".repeat(64), chainId: job.chainId, minerId: "miner1" };
    const res = await fetch(`http://127.0.0.1:${ctx.port}/submit-share`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(share) });
    const body = await res.json();
    assert.equal(res.status, 400);
    assert.equal(body.code, "SHARE_UNSEALED");
  } finally {
    await closeServer(ctx);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B47 share: restart keeps credit once and rejects same share", async () => {
  const { generateValidatorKey, DEFAULT_STAKE } = await import("../node/tools.js");
  const { createGenesisConfig } = await import("../chain/core.js");
  const keys = [];
  for (let i = 0; i < 2; i++) keys.push(await generateValidatorKey());
  const genesis = createGenesisConfig({ chainId: "b47-test", timestamp: 1700000000000, allocations: [], validators: keys.map(k => ({ publicKey: k.publicKey, stake: DEFAULT_STAKE })), maxShareBps: 4000, rules: "hybrid-v1", powTarget: "0000" + "f".repeat(60) });
  const dir = mkdtempSync(join(tmpdir(), "b47ss-"));
  let ctx = await makeServer(dir, genesis);
  let packet;
  try {
    const v = await makeValidShare(ctx.port);
    packet = v.packet;
    const res = await fetch(`http://127.0.0.1:${ctx.port}/submit-share`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ packet, minerId: "miner1" }) });
    const body = await res.json();
    assert.equal(body.accepted, true);
  } finally {
    await closeServer(ctx);
  }
  ctx = await makeServer(dir, genesis);
  try {
    const res = await fetch(`http://127.0.0.1:${ctx.port}/submit-share`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ packet, minerId: "miner1" }) });
    const body = await res.json();
    assert.equal(res.status, 400);
    // rejected (duplicate or unknown job) and credit stays one
    const stats = ctx.node.p2pStats();
    assert.equal(stats.credited, 1);
  } finally {
    await closeServer(ctx);
    rmSync(dir, { recursive: true, force: true });
  }
});
