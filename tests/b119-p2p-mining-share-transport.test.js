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

async function makeServer(dataDir) {
  const keys = [];
  for (let i = 0; i < 2; i++) keys.push(await generateValidatorKey());
  const genesis = createGenesisConfig({ chainId: "b119-share", timestamp: 1700000000000, allocations: [], validators: keys.map(k => ({ publicKey: k.publicKey, stake: DEFAULT_STAKE })), maxShareBps: 4000, rules: "hybrid-v1", powTarget: "0000" + "f".repeat(60) });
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
  return { server, node, port, dataDir, genesis };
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
  return { job, share, packet: channelPacketToBase64(pkt) };
}

test("B119 p2p share: three nodes each accept a hybrid share once", async () => {
  const dirs = [mkdtempSync(join(tmpdir(), "b119n1-")), mkdtempSync(join(tmpdir(), "b119n2-")), mkdtempSync(join(tmpdir(), "b119n3-"))];
  const cs = await Promise.all(dirs.map(makeServer));
  try {
    for (const c of cs) {
      const v = await makeValidShare(c.port);
      const res = await fetch(`http://127.0.0.1:${c.port}/submit-share`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ packet: v.packet, minerId: "miner1" }) });
      const body = await res.json();
      assert.equal(res.status, 200, JSON.stringify(body));
      assert.equal(body.accepted, true);
      const res2 = await fetch(`http://127.0.0.1:${c.port}/submit-share`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ packet: v.packet, minerId: "miner1" }) });
      const body2 = await res2.json();
      assert.equal(res2.status, 400);
      assert.equal(body2.accepted, false);
    }
  } finally {
    await Promise.all(cs.map(closeServer));
    dirs.forEach(d => rmSync(d, { recursive: true, force: true }));
  }
});

test("B119 transport: duplicate share is not credited twice", async () => {
  const { generateKeyPairSync, sign } = await import("node:crypto");
  const { x25519 } = await import("@noble/curves/ed25519.js");
  const mlkem = await import("../chain/pqc/mlkem768.js");
  const sk = x25519.utils.randomSecretKey();
  const pk = x25519.getPublicKey(sk);
  const kem = mlkem.keygen();
  const t = new HybridPeerTransport({ localKeys: { x25519PublicKey: pk, mlkemPublicKey: kem.publicKey }, localSecret: { x25519SecretKey: sk, mlkemSecretKey: kem.secretKey }, now: () => 1000 });
  const kp = generateKeyPairSync("ed25519");
  const pubHex = kp.publicKey.export({ type: "spki", format: "der" }).slice(-32).toString("hex");
  t.registerMiner("miner1", pubHex);
  const job = t.issueJob("miner1", { expiresAt: 10_000 }, { minerPublicKey: pubHex });
  const sig = sign(null, Buffer.from(`miner1:${job.jobId}:1`, "utf8"), kp.privateKey).toString("hex");
  // First submission accepted.
  const first = t.submitShare("miner1", job.jobId, 1, sig);
  assert.equal(first.accepted, true);
  // Resend of the same share must not be credited again.
  assert.throws(() => t.submitShare("miner1", job.jobId, 1, sig), { code: "HYBRID_TRANSPORT_REPLAYED_SHARE" });
  assert.equal(t.counters.replayedShare, 1);
  assert.equal(t.submissionStore.has(`${"miner1"}:${job.jobId}:${1}`), true);
});
