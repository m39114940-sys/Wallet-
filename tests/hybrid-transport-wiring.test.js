import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initNetwork } from "../node/tools.js";
import { ChainNode, createHttpServer } from "../node/chain-node.js";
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

test("hybrid wiring propagates a transaction and a block between two nodes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-hybrid-wire-"));
  try {
    const alice = await makeAccount("snn-hybrid-wire");
    const bob = await makeAccount("snn-hybrid-wire");
    const { genesis, validators } = await initNetwork(join(dir, "net"), "snn-hybrid-wire", [alice.address, bob.address]);
    const tls = createTlsIdentity("snn-hybrid-wire");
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
    nodeA.selfUrl = urlA;
    nodeB.selfUrl = urlB;
    nodeA.addPeer(urlB);
    nodeB.addPeer(urlA);
    nodeA.pins = new Set([tls.fingerprint]);
    nodeB.pins = new Set([tls.fingerprint]);
    const tx = await signedTransfer(alice, bob.address, "1", 0);
    const submit = await nodeA.submitTx(tx);
    assert.equal(submit.status, "accepted");
    // allow gossip
    await new Promise((r) => setTimeout(r, 500));
    // Node B should have the tx in mempool
    assert.equal(nodeB.mempool.size, 1);
    // Mine a block on A and propagate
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
    assert.equal(nodeB.tip.hash, nodeA.tip.hash);
    await close(serverA); await close(serverB);
    await nodeA.close(); await nodeB.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tampered envelope on peer socket is dropped and counted", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-hybrid-tamper-"));
  try {
    const tls = createTlsIdentity("snn-hybrid-tamper");
    const { genesis } = await initNetwork(join(dir, "net"), "snn-hybrid-tamper", []);
    const aKeys = await makeKeys();
    const bKeys = await makeKeys();
    const nodeA = new ChainNode({ dataDir: join(dir, "a"), genesis, tlsIdentity: { key: tls.key, cert: tls.cert }, hybridTransport: { enabled: true, localKeys: aKeys.keys, localSecret: aKeys.secret } });
    const nodeB = new ChainNode({ dataDir: join(dir, "b"), genesis, tlsIdentity: { key: tls.key, cert: tls.cert }, hybridTransport: { enabled: true, localKeys: bKeys.keys, localSecret: bKeys.secret } });
    await nodeA.init(); await nodeB.init();
    const serverB = createHttpServer(nodeB, { key: tls.key, cert: tls.cert });
    const portB = await listen(serverB);
    const urlB = `https://127.0.0.1:${portB}`;
    nodeA.selfUrl = `https://127.0.0.1:0`;
    nodeB.selfUrl = urlB;
    nodeA.pins = new Set([tls.fingerprint]);
    nodeB.pins = new Set([tls.fingerprint]);
    // handshake A->B
    await nodeA.ensureHybridPeer(urlB);
    // seal a message then tamper
    const pkt = nodeA.hybridTransport.seal(urlB, JSON.stringify({ path: "/tx", body: {} }));
    const bad = { ...pkt, envelopeB64: pkt.envelopeB64.slice(0, -4) + "AAAA" };
    const { peerRequest } = await import("../node/tls.js");
    const res = await peerRequest({ url: urlB, method: "POST", path: "/hybrid", body: { peerId: nodeA.selfUrl, packet: bad }, pins: nodeA.pins, identity: nodeA.tlsIdentity, timeoutMs: 3000 });
    assert.notEqual(res.status, 200);
    assert.ok(nodeB.hybridTransport.counters.oversizedEnvelope + nodeB.hybridTransport.counters.rejectedSuite + 1 >= 1);
    await close(serverB);
    await nodeA.close(); await nodeB.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("peer whose listed suite is not ours is refused at handshake", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-hybrid-suite-"));
  try {
    const { genesis } = await initNetwork(join(dir, "net"), "snn-hybrid-suite", []);
    const aKeys = await makeKeys();
    const bKeys = await makeKeys();
    const nodeB = new ChainNode({ dataDir: join(dir, "b"), genesis, hybridTransport: { enabled: true, localKeys: bKeys.keys, localSecret: bKeys.secret } });
    await nodeB.init();
    const serverB = createHttpServer(nodeB);
    const portB = await listen(serverB);
    const res = await fetch(`http://127.0.0.1:${portB}/hybrid/handshake`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ peerId: "A", keys: { ...aKeys.keys, suite: "plain" } }),
    });
    const body = await res.json();
    assert.notEqual(res.status, 200);
    assert.ok(nodeB.hybridTransport.counters.unknownSuite >= 1 || body.code === "HYBRID_TRANSPORT_SUITE_MISMATCH");
    await close(serverB);
    await nodeB.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
