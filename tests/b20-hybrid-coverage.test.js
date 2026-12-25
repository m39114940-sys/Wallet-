import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HybridPeerTransport, HYBRID_TRANSPORT_SUITE } from "../node/hybrid-mining-transport.js";
import { ChainNode, createHttpServer } from "../node/chain-node.js";
import { initNetwork } from "../node/tools.js";
import { createTlsIdentity } from "../node/tls.js";
import { signText } from "../chain/crypto.js";
import { voteMessage } from "../chain/core.js";
import { makeAccount, signedTransfer } from "./helpers.js";

async function makeKeys() {
  const { x25519 } = await import("@noble/curves/ed25519.js");
  const sk = x25519.utils.randomSecretKey();
  const pk = x25519.getPublicKey(sk);
  const mlkem = await import("../chain/pqc/mlkem768.js");
  const kem = mlkem.keygen();
  return { keys: { x25519PublicKey: pk, mlkemPublicKey: kem.publicKey }, secret: { x25519SecretKey: sk, mlkemSecretKey: kem.secretKey } };
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}
function close(server) { return new Promise((resolve) => server.close(resolve)); }

test("B20: downgrade attempt is rejected at handshake", async () => {
  const a = await makeKeys();
  const b = await makeKeys();
  const tb = new HybridPeerTransport({ localKeys: b.keys, localSecret: b.secret });
  assert.throws(() => tb.handshake("A", { ...a.keys, suite: "plain" }), (e) => e.code === "HYBRID_TRANSPORT_SUITE_MISMATCH");
  assert.throws(() => tb.handshake("A", { ...a.keys, mlkemPublicKey: undefined }), (e) => e.code === "HYBRID_TRANSPORT_BAD_KEYS");
});

test("B20: truncated or mislabelled hybrid message is rejected", async () => {
  const a = await makeKeys();
  const b = await makeKeys();
  const ta = new HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret });
  const tb = new HybridPeerTransport({ localKeys: b.keys, localSecret: b.secret });
  ta.handshake("B", b.keys);
  tb.handshake("A", a.keys);
  const pkt = ta.seal("B", "hello", { chainId: "c" });
  const truncated = { ...pkt, envelopeB64: pkt.envelopeB64.slice(0, -4) + "AAAA" };
  assert.throws(() => tb.open("A", truncated, { chainId: "c" }));
  const mislabelled = { ...pkt, suite: "plain" };
  assert.throws(() => tb.open("A", mislabelled, { chainId: "c" }), (e) => e.code === "HYBRID_TRANSPORT_SUITE_MISMATCH");
});

test("B20: rotation overlap accepts in-flight message and retired key is refused", async () => {
  let now = 1000;
  const old = await makeKeys();
  const fresh = await makeKeys();
  const recipient = new HybridPeerTransport({ localKeys: old.keys, localSecret: old.secret, now: () => now, rotationWindowMs: 100 });
  const sender = await makeKeys();
  const ts = new HybridPeerTransport({ localKeys: sender.keys, localSecret: sender.secret });
  ts.handshake("R", old.keys);
  recipient.handshake("S", sender.keys);
  const inFlight = ts.seal("R", "in-flight", { chainId: "c" });
  recipient.rotateKeys(fresh.keys, fresh.secret);
  assert.equal(new TextDecoder().decode(recipient.open("S", inFlight, { chainId: "c" })), "in-flight");
  now = 1200;
  assert.throws(() => recipient.open("S", inFlight, { chainId: "c" }));
});

test("B20: crash during rotation recovers a usable key", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-b20-rot-"));
  try {
    const old = await makeKeys();
    const fresh = await makeKeys();
    const t = new HybridPeerTransport({ localKeys: old.keys, localSecret: old.secret, now: () => 1000, rotationWindowMs: 100, dataDir: join(dir, "data") });
    t.rotateKeys(fresh.keys, fresh.secret);
    const recovered = new HybridPeerTransport({ localKeys: old.keys, localSecret: old.secret, now: () => 2000, dataDir: join(dir, "data") });
    assert.ok(Buffer.from(recovered.localKeys.x25519PublicKey).equals(Buffer.from(fresh.keys.x25519PublicKey)));
    const sender = await makeKeys();
    const ts = new HybridPeerTransport({ localKeys: sender.keys, localSecret: sender.secret });
    ts.handshake("R", recovered.localKeys);
    recovered.handshake("S", sender.keys);
    const pkt = ts.seal("R", "after-recovery", { chainId: "c" });
    assert.equal(new TextDecoder().decode(recovered.open("S", pkt, { chainId: "c" })), "after-recovery");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B20: two nodes negotiate hybrid and exchange a block", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-b20-wire-"));
  try {
    const alice = await makeAccount("snn-b20-wire");
    const bob = await makeAccount("snn-b20-wire");
    const { genesis, validators } = await initNetwork(join(dir, "net"), "snn-b20-wire", [alice.address, bob.address]);
    const tls = createTlsIdentity("snn-b20-wire");
    const aKeys = await makeKeys();
    const bKeys = await makeKeys();
    const nodeA = new ChainNode({ dataDir: join(dir, "a"), genesis, validator: validators[0], tlsIdentity: { key: tls.key, cert: tls.cert }, hybridTransport: { enabled: true, localKeys: aKeys.keys, localSecret: aKeys.secret } });
    const nodeB = new ChainNode({ dataDir: join(dir, "b"), genesis, tlsIdentity: { key: tls.key, cert: tls.cert }, hybridTransport: { enabled: true, localKeys: bKeys.keys, localSecret: bKeys.secret } });
    await nodeA.init(); await nodeB.init();
    const serverA = createHttpServer(nodeA, { key: tls.key, cert: tls.cert });
    const serverB = createHttpServer(nodeB, { key: tls.key, cert: tls.cert });
    const portA = await listen(serverA);
    const portB = await listen(serverB);
    const urlA = `https://127.0.0.1:${portA}`;
    const urlB = `https://127.0.0.1:${portB}`;
    nodeA.selfUrl = urlA; nodeB.selfUrl = urlB;
    nodeA.addPeer(urlB); nodeB.addPeer(urlA);
    nodeA.pins = new Set([tls.fingerprint]); nodeB.pins = new Set([tls.fingerprint]);
    const tx = await signedTransfer(alice, bob.address, "1", 0);
    const submit = await nodeA.submitTx(tx);
    assert.equal(submit.status, "accepted");
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(nodeB.mempool.size, 1);
    const proposal = await nodeA.assemble([]);
    const signatures = [];
    for (const v of validators.slice(0, 3)) {
      signatures.push({ validator: v.publicKey, signature: await signText(v.privateKeyDer, voteMessage(genesis.chainId, "precommit", proposal.height, 0, proposal.hash)) });
    }
    const block = { ...proposal, certificate: { round: 0, signatures } };
    const res = await nodeA.receiveBlock(block);
    assert.equal(res.accepted, true);
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(nodeB.tip.height, nodeA.tip.height);
    await close(serverA); await close(serverB);
    await nodeA.close(); await nodeB.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});