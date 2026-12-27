import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode, createHttpServer } from "../../node/chain-node.js";
import { createGenesisConfig } from "../../chain/core.js";
import { generateValidatorKey, DEFAULT_STAKE } from "../../node/tools.js";
import { HybridPeerTransport } from "../../node/hybrid-mining-transport.js";
import { sealChannelMessage, channelPacketToBase64 } from "../../node/hybrid-message-channel.js";
import { generateHybridKeyPair, signHybrid } from "../../chain/pqc/hybrid-signature.js";
import { workHash } from "../../chain/pow.js";

async function makeServer(dataDir, genesis) {
  if (!genesis) {
    const keys = [];
    for (let i = 0; i < 2; i++) keys.push(await generateValidatorKey());
    genesis = createGenesisConfig({ chainId: "b50-ss", timestamp: 1700000000000, allocations: [], validators: keys.map(k => ({ publicKey: k.publicKey, stake: DEFAULT_STAKE })), maxShareBps: 4000, rules: "hybrid-v1", powTarget: "0000" + "f".repeat(60) });
  }
  const { x25519 } = await import("@noble/curves/ed25519.js");
  const mlkem = await import("../../chain/pqc/mlkem768.js");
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
  return { server, node, port, dataDir, genesis };
}

async function closeServer(ctx) {
  await new Promise((resolve) => ctx.server.close(resolve));
  try { await ctx.node.close(); } catch {}
}

async function makeValidShare(port, minerId = "miner1", keySeed = 7) {
  const job = await (await fetch(`http://127.0.0.1:${port}/work`)).json();
  const { keys } = await (await fetch(`http://127.0.0.1:${port}/hybrid-identity`)).json();
  const target = BigInt("0x" + job.target);
  const header = { chainId: job.chainId, height: job.height, parentHash: job.parentHash, merkleRoot: job.merkleRoot, timestamp: job.timestamp, target, nonce: 0 };
  const hash = workHash(header).toString(16).padStart(64, "0");
  const kp = generateHybridKeyPair({ enabled: true, ed25519Seed: new Uint8Array(32).fill(keySeed), mldsaSeed: new Uint8Array(32).fill(keySeed + 2) });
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

async function submit(port, packet, minerId = "miner1") {
  const res = await fetch(`http://127.0.0.1:${port}/submit-share`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ packet, minerId }) });
  return { status: res.status, body: await res.json() };
}

test("B50 e2e: valid signed share accepted", async () => {
  const dir = mkdtempSync(join(tmpdir(), "b50ss-"));
  const ctx = await makeServer(dir);
  try {
    const { packet } = await makeValidShare(ctx.port);
    const r = await submit(ctx.port, packet);
    assert.equal(r.status, 200);
    assert.equal(r.body.accepted, true);
  } finally {
    await closeServer(ctx); rmSync(dir, { recursive: true, force: true });
  }
});

test("B50 e2e: tampered signature rejected", async () => {
  const dir = mkdtempSync(join(tmpdir(), "b50ss-"));
  const ctx = await makeServer(dir);
  try {
    const { packet, share } = await makeValidShare(ctx.port);
    // tamper signature bytes in a re-sealed packet
    const { keys } = await (await fetch(`http://127.0.0.1:${ctx.port}/hybrid-identity`)).json();
    const badShare = { ...share, signature: share.signature.replace(/^./, share.signature[0] === "0" ? "1" : "0") };
    const pkt = sealChannelMessage(keys, JSON.stringify(badShare), { chainId: share.chainId });
    const r = await submit(ctx.port, channelPacketToBase64(pkt));
    assert.equal(r.status, 400);
    assert.equal(r.body.code, "SHARE_SIGNATURE_INVALID");
  } finally {
    await closeServer(ctx); rmSync(dir, { recursive: true, force: true });
  }
});

test("B50 e2e: wrong key rejected", async () => {
  const dir = mkdtempSync(join(tmpdir(), "b50ss-"));
  const ctx = await makeServer(dir);
  try {
    const v = await makeValidShare(ctx.port, "miner1", 7);
    // rebuild share with a different keypair but original signature
    const job = v.job;
    const { keys } = await (await fetch(`http://127.0.0.1:${ctx.port}/hybrid-identity`)).json();
    const other = generateHybridKeyPair({ enabled: true, ed25519Seed: new Uint8Array(32).fill(99), mldsaSeed: new Uint8Array(32).fill(101) });
    const badShare = { ...v.share, publicKey: Buffer.from(other.ed25519.publicKey).toString("hex"), mlPublicKey: Buffer.from(other.mldsa65.publicKey).toString("hex") };
    const pkt = sealChannelMessage(keys, JSON.stringify(badShare), { chainId: job.chainId });
    const r = await submit(ctx.port, channelPacketToBase64(pkt));
    assert.equal(r.status, 400);
    assert.equal(r.body.code, "SHARE_SIGNATURE_INVALID");
  } finally {
    await closeServer(ctx); rmSync(dir, { recursive: true, force: true });
  }
});

test("B50 e2e: changed payload (minerId) rejected", async () => {
  const dir = mkdtempSync(join(tmpdir(), "b50ss-"));
  const ctx = await makeServer(dir);
  try {
    const v = await makeValidShare(ctx.port);
    const { keys } = await (await fetch(`http://127.0.0.1:${ctx.port}/hybrid-identity`)).json();
    const badShare = { ...v.share, minerId: "miner2" };
    const pkt = sealChannelMessage(keys, JSON.stringify(badShare), { chainId: v.job.chainId });
    const r = await submit(ctx.port, channelPacketToBase64(pkt), "miner2");
    assert.equal(r.status, 400);
    assert.equal(r.body.code, "SHARE_SIGNATURE_INVALID");
  } finally {
    await closeServer(ctx); rmSync(dir, { recursive: true, force: true });
  }
});

test("B50 e2e: half signature (truncated envelope) rejected", async () => {
  const dir = mkdtempSync(join(tmpdir(), "b50ss-"));
  const ctx = await makeServer(dir);
  try {
    const v = await makeValidShare(ctx.port);
    const { keys } = await (await fetch(`http://127.0.0.1:${ctx.port}/hybrid-identity`)).json();
    const badShare = { ...v.share, signature: v.share.signature.slice(0, 40) };
    const pkt = sealChannelMessage(keys, JSON.stringify(badShare), { chainId: v.job.chainId });
    const r = await submit(ctx.port, channelPacketToBase64(pkt));
    assert.equal(r.status, 400);
    assert.equal(r.body.code, "SHARE_SIGNATURE_INVALID");
  } finally {
    await closeServer(ctx); rmSync(dir, { recursive: true, force: true });
  }
});

test("B50 e2e: replay of another share signature rejected", async () => {
  const dir = mkdtempSync(join(tmpdir(), "b50ss-"));
  const ctx = await makeServer(dir);
  try {
    const v1 = await makeValidShare(ctx.port, "miner1", 7);
    const r1 = await submit(ctx.port, v1.packet);
    assert.equal(r1.status, 200);
    // second share reuses v1's signature but different nonce/hash -> message differs
    const v2 = await makeValidShare(ctx.port, "miner1", 8);
    const { keys } = await (await fetch(`http://127.0.0.1:${ctx.port}/hybrid-identity`)).json();
    const replayShare = { ...v2.share, signature: v1.share.signature, publicKey: v1.share.publicKey, mlPublicKey: v1.share.mlPublicKey };
    const pkt = sealChannelMessage(keys, JSON.stringify(replayShare), { chainId: v2.job.chainId });
    const r2 = await submit(ctx.port, channelPacketToBase64(pkt));
    assert.equal(r2.status, 400);
    // either invalid signature or duplicate share is acceptable rejection
    assert.ok(r2.body.code === "SHARE_SIGNATURE_INVALID" || r2.body.code === "DUPLICATE_SHARE" || r2.body.code === "SHARE_POW_INVALID");
  } finally {
    await closeServer(ctx); rmSync(dir, { recursive: true, force: true });
  }
});
