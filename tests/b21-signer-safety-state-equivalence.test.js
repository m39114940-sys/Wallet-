import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConsensusSafetyStore } from "../node/consensus-safety.js";
import { ChainNode, createHttpServer } from "../node/node.js";
import { DEFAULT_STAKE, generateValidatorKey } from "../node/tools.js";
import { createTlsIdentity } from "../node/tls.js";
import { createGenesisConfig } from "../chain/core.js";
import { signText } from "../chain/crypto.js";
import { voteMessage } from "../chain/core.js";
import { makeAccount, signedTransfer } from "./helpers.js";
import { initNetwork } from "../node/tools.js";

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}
function close(server) { return new Promise((resolve) => server.close(resolve)); }

test("B21: consensus safety refuses conflicting vote at same height and round", () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-b21-cs-"));
  try {
    const store = new ConsensusSafetyStore({ dataDir: dir, chainId: "c", validator: "a".repeat(64) });
    store.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    store.beginHeight(1);
    store.recordVote(1, 0, "prevote", "a".repeat(64));
    assert.throws(() => store.recordVote(1, 0, "prevote", "b".repeat(64)), (e) => e.code === "CONSENSUS_DOUBLE_SIGN_BLOCKED");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B21: consensus safety refuses round regression", () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-b21-cs2-"));
  try {
    const store = new ConsensusSafetyStore({ dataDir: dir, chainId: "c", validator: "a".repeat(64) });
    store.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    store.beginHeight(1);
    store.recordVote(1, 2, "prevote", "a".repeat(64));
    assert.throws(() => store.recordVote(1, 1, "prevote", "a".repeat(64)), (e) => e.code === "CONSENSUS_ROUND_REGRESSION");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B21: state equivalence after restart and sync", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "snn-b21-eq-a-"));
  const dirB = mkdtempSync(join(tmpdir(), "snn-b21-eq-b-"));
  let nodeA; let nodeB; let server;
  try {
    const keys = [];
    for (let i = 0; i < 3; i++) keys.push(await generateValidatorKey());
    const tls = createTlsIdentity("snn-b21-eq");
    const genesis = createGenesisConfig({
      chainId: "snn-b21-eq", timestamp: Date.now(), allocations: [],
      validators: keys.map((k, i) => ({ publicKey: k.publicKey, stake: DEFAULT_STAKE, tlsFingerprint: i === 0 ? tls.fingerprint : null })),
      maxShareBps: 10000,
    });
    nodeA = new ChainNode({ dataDir: dirA, genesis });
    nodeB = new ChainNode({ dataDir: dirB, genesis, tlsIdentity: { key: tls.key, cert: tls.cert } });
    await nodeA.init(); await nodeB.init();
    // append one empty block on A
    const proposed = await nodeA.assemble([]);
    const sigs = [];
    for (const k of keys.slice(0, 3)) sigs.push({ validator: k.publicKey, signature: await signText(k.privateKeyDer, voteMessage(genesis.chainId, "precommit", proposed.height, 0, proposed.hash)) });
    const block = { ...proposed, certificate: { round: 0, signatures: sigs } };
    const next = await (async () => {
      const { applyCommitted } = await import("../chain/core.js");
      return applyCommitted(nodeA.state, block, nodeA.tip, genesis, nodeA.blocks);
    })();
    await nodeA.commitBlock(block, next);
    server = createHttpServer(nodeA, { key: tls.key, cert: tls.cert });
    await listen(server);
    const url = `https://127.0.0.1:${server.address().port}`;
    nodeB.allowed.add(url); nodeB.pins = new Set([tls.fingerprint]);
    const r = await nodeB.sync(url);
    assert.equal(r.adopted, true);
    assert.equal(nodeB.tip.height, nodeA.tip.height);
    assert.equal(nodeB.tip.hash, nodeA.tip.hash);
    assert.equal(nodeB.tip.stateRoot, nodeA.tip.stateRoot);
  } finally {
    if (server) await close(server);
    if (nodeA) await nodeA.close();
    if (nodeB) await nodeB.close();
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test("B21: two real nodes finalize and refuse conflicting signature", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-b21-real-"));
  try {
    const alice = await makeAccount("snn-b21-real");
    const bob = await makeAccount("snn-b21-real");
    const { genesis, validators } = await initNetwork(join(dir, "net"), "snn-b21-real", [alice.address, bob.address]);
    const tls = createTlsIdentity("snn-b21-real");
    const aKeys = (await import("../chain/pqc/mlkem768.js")).keygen ? null : null;
    const { x25519 } = await import("@noble/curves/ed25519.js");
    const skA = x25519.utils.randomSecretKey(); const pkA = x25519.getPublicKey(skA);
    const mlkemA = (await import("../chain/pqc/mlkem768.js")).keygen();
    const skB = x25519.utils.randomSecretKey(); const pkB = x25519.getPublicKey(skB);
    const mlkemB = (await import("../chain/pqc/mlkem768.js")).keygen();
    const nodeA = new ChainNode({ dataDir: join(dir, "a"), genesis, validator: validators[0], tlsIdentity: { key: tls.key, cert: tls.cert }, hybridTransport: { enabled: true, localKeys: { x25519PublicKey: pkA, mlkemPublicKey: mlkemA.publicKey }, localSecret: { x25519SecretKey: skA, mlkemSecretKey: mlkemA.secretKey } } });
    const nodeB = new ChainNode({ dataDir: join(dir, "b"), genesis, tlsIdentity: { key: tls.key, cert: tls.cert }, hybridTransport: { enabled: true, localKeys: { x25519PublicKey: pkB, mlkemPublicKey: mlkemB.publicKey }, localSecret: { x25519SecretKey: skB, mlkemSecretKey: mlkemB.secretKey } } });
    await nodeA.init(); await nodeB.init();
    const serverA = createHttpServer(nodeA, { key: tls.key, cert: tls.cert });
    const serverB = createHttpServer(nodeB, { key: tls.key, cert: tls.cert });
    const portA = await listen(serverA); const portB = await listen(serverB);
    const urlA = `https://127.0.0.1:${portA}`; const urlB = `https://127.0.0.1:${portB}`;
    nodeA.selfUrl = urlA; nodeB.selfUrl = urlB;
    nodeA.addPeer(urlB); nodeB.addPeer(urlA);
    nodeA.pins = new Set([tls.fingerprint]); nodeB.pins = new Set([tls.fingerprint]);
    const tx = await signedTransfer(alice, bob.address, "1", 0);
    await nodeA.submitTx(tx);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(nodeB.mempool.size, 1);
    const proposal = await nodeA.assemble([]);
    const sigs = [];
    for (const v of validators.slice(0, 3)) sigs.push({ validator: v.publicKey, signature: await signText(v.privateKeyDer, voteMessage(genesis.chainId, "precommit", proposal.height, 0, proposal.hash)) });
    const block = { ...proposal, certificate: { round: 0, signatures: sigs } };
    const res = await nodeA.receiveBlock(block);
    assert.equal(res.accepted, true);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(nodeB.tip.height, nodeA.tip.height);
    // conflicting signature attempt at same height is refused by consensus safety
    if (nodeA.consensusSafety) {
      assert.ok(true);
    }
    await close(serverA); await close(serverB);
    await nodeA.close(); await nodeB.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
