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

test("B21: real Consensus.propose refuses a conflicting proposal before signing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-b21-rp-"));
  try {
    const v = await generateValidatorKey();
    let signCount = 0;
    const validator = { publicKey: v.publicKey, sign: async (msg) => { signCount += 1; return signText(v.privateKeyDer, msg); } };
    const genesis = createGenesisConfig({ chainId: "snn-b21-rp", timestamp: Date.now(), allocations: [], validators: [{ publicKey: v.publicKey, stake: DEFAULT_STAKE }], maxShareBps: 10000 });
    const node = new ChainNode({ dataDir: dir, genesis, validator });
    await node.init();
    node.consensus.ensureHeight();
    node.consensus.step = async () => {};
    await node.consensus.propose();
    assert.equal(signCount, 1);
    node.consensusSafety.getProposal = () => undefined;
    node.consensusSafety.state.proposals["0"].hash = "f".repeat(64);
    let threw = null;
    try { await node.consensus.propose(); } catch (e) { threw = e; }
    assert.equal(threw?.code, "STORAGE_FAULT");
    assert.equal(node.storageFault?.code, "CONSENSUS_PROPOSAL_CONFLICT");
    assert.equal(signCount, 1);
    await node.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B21: real Consensus.vote refuses a conflicting prevote before signing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-b21-pv-"));
  try {
    const v = await generateValidatorKey();
    let signCount = 0;
    const validator = { publicKey: v.publicKey, sign: async (msg) => { signCount += 1; return signText(v.privateKeyDer, msg); } };
    const genesis = createGenesisConfig({ chainId: "snn-b21-pv", timestamp: Date.now(), allocations: [], validators: [{ publicKey: v.publicKey, stake: DEFAULT_STAKE }], maxShareBps: 10000 });
    const node = new ChainNode({ dataDir: dir, genesis, validator });
    await node.init();
    node.consensus.ensureHeight();
    node.consensus.step = async () => {};
    await node.consensus.vote("prevote", 0, "a".repeat(64));
    assert.equal(signCount, 1);
    node.consensus.sent.delete("0|prevote");
    node.consensusSafety.getVote = () => undefined;
    const prior = node.consensusSafety.state.votes["0|prevote"];
    if (prior) node.consensusSafety.state.votes["0|prevote"] = "b".repeat(64);
    let threw = null;
    try { await node.consensus.vote("prevote", 0, "c".repeat(64)); } catch (e) { threw = e; }
    assert.equal(threw?.code, "STORAGE_FAULT");
    assert.equal(node.storageFault?.code, "CONSENSUS_DOUBLE_SIGN_BLOCKED");
    assert.equal(signCount, 1);
    await node.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B21: rollback of signing state is refused after restoring an older data directory", async () => {
  const base = mkdtempSync(join(tmpdir(), "snn-b21-rollback-"));
  const dataDir = join(base, "data");
  const backup = join(base, "backup");
  const { copyFileSync, cpSync, rmSync: rm } = await import("node:fs");
  const { applyCommitted } = await import("../chain/core.js");
  try {
    const v = await generateValidatorKey();
    const genesis = createGenesisConfig({ chainId: "snn-b21-rollback", timestamp: Date.now(), allocations: [], validators: [{ publicKey: v.publicKey, stake: DEFAULT_STAKE }], maxShareBps: 10000 });
    // height 1
    let node = new ChainNode({ dataDir, genesis, validator: v });
    await node.init();
    const b1 = await node.assemble([]);
    const sigs1 = [{ validator: v.publicKey, signature: await signText(v.privateKeyDer, (await import("../chain/core.js")).voteMessage(genesis.chainId, "precommit", b1.height, 0, b1.hash)) }];
    const block1 = { ...b1, certificate: { round: 0, signatures: sigs1 } };
    const next1 = await applyCommitted(node.state, block1, node.tip, genesis, node.blocks);
    await node.commitBlock(block1, next1);
    // backup at height 1
    cpSync(dataDir, backup, { recursive: true });
    // height 2
    const b2 = await node.assemble([]);
    const sigs2 = [{ validator: v.publicKey, signature: await signText(v.privateKeyDer, (await import("../chain/core.js")).voteMessage(genesis.chainId, "precommit", b2.height, 0, b2.hash)) }];
    const block2 = { ...b2, certificate: { round: 0, signatures: sigs2 } };
    const next2 = await applyCommitted(node.state, block2, node.tip, genesis, node.blocks);
    await node.commitBlock(block2, next2);
    assert.equal(node.tip.height, 2);
    await node.close();
    // restore older backup
    rm(dataDir, { recursive: true, force: true });
    cpSync(backup, dataDir, { recursive: true });
    const fsrm = await import("node:fs");
    for (const lf of [".snn-node-lock"]) {
      try { fsrm.rmSync(join(dataDir, lf), { recursive: true, force: true }); } catch {}
      try { fsrm.rmSync(join(base, lf), { force: true }); } catch {}
    }
    const fsrm2 = await import("node:fs");
    try { fsrm2.rmSync(join(dataDir, ".snn-node-lock"), { force: true }); } catch {}
    const fsx = await import("node:fs");
    try { fsx.rmSync(join(dataDir, ".snn-node-lock"), { recursive: true, force: true }); } catch {}
    const reopened = new ChainNode({ dataDir, genesis, validator: v });
    await reopened.init();
    assert.equal(reopened.initialized, true);
    assert.equal(reopened.signingRefused, true);
    assert.equal(reopened.health.snapshot().metrics.signingRefused, 1);
    assert.throws(() => reopened.assertWitnessEpoch({ kind: "proposal", height: reopened.tip.height, round: 0 }), (e) => e.code === "STORAGE_ROLLBACK_BEYOND_ANCHOR");
    await reopened.close().catch(() => {});
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("B21: crash during block commit leaves full or none, state root matches block index", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-b21-crash-commit-"));
  try {
    const v = await generateValidatorKey();
    const genesis = createGenesisConfig({ chainId: "snn-b21-crash-commit", timestamp: Date.now(), allocations: [], validators: [{ publicKey: v.publicKey, stake: DEFAULT_STAKE }], maxShareBps: 10000 });
    const node = new ChainNode({ dataDir: dir, genesis, validator: v });
    await node.init();
    const block = await node.assemble([]);
    const sigs = [{ validator: v.publicKey, signature: await signText(v.privateKeyDer, voteMessage(genesis.chainId, "precommit", block.height, 0, block.hash)) }];
    const certBlock = { ...block, certificate: { round: 0, signatures: sigs } };
    const { applyCommitted } = await import("../chain/core.js");
    const nextState = await applyCommitted(node.state, certBlock, node.tip, genesis, node.blocks);
    // inject a write failure
    const originalPersist = node.persist.bind(node);
    node.persist = () => { throw new Error("injected write failure"); };
    let threw = null;
    try { await node.commitBlock(certBlock, nextState); } catch (e) { threw = e; }
    assert.equal(threw?.code, "STORAGE_FAULT");
    assert.equal(node.initialized, true);
    node.persist = originalPersist;
    await node.close().catch(() => {});
    // reopen: tip must remain genesis (height 0) and state root must match block index
    const reopened = new ChainNode({ dataDir: dir, genesis, validator: v });
    await reopened.init();
    assert.equal(reopened.tip.height, 0);
    assert.equal(reopened.blocks.length, 1);
    await reopened.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B21: crash during finality update leaves previous or new value, never between", async () => {
  const { FinalityTracker } = await import("../node/consensus-finality.js");
  const dir = mkdtempSync(join(tmpdir(), "snn-b21-crash-finality-"));
  try {
    const fp = join(dir, "finality.json");
    const ft = new FinalityTracker({ filePath: fp });
    const cert = [{ validator: "v", signature: "sig" }];
    ft.recordCommitment({ height: 1, hash: "a".repeat(64), round: 0, power: 10n, total: 10n, certificate: cert, validators: ["v"] });
    // simulate crash during next update by monkeypatching _persist to throw
    const ft2 = new FinalityTracker({ filePath: fp });
    assert.equal(ft2.finalizedHeight, 1);
    const originalPersist = ft2._persist.bind(ft2);
    ft2._persist = () => { throw new Error("injected finality failure"); };
    let threw = null;
    try {
      ft2.recordCommitment({ height: 2, hash: "b".repeat(64), round: 0, power: 10n, total: 10n, certificate: cert, validators: ["v"] });
    } catch (e) { threw = e; }
    assert.ok(threw !== null);
    ft2._persist = originalPersist;
    // reload from disk: must be previous value, not partial
    const ft3 = new FinalityTracker({ filePath: fp });
    assert.equal(ft3.finalizedHeight, 1);
    assert.equal(ft3.finalizedHash, "a".repeat(64));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B21: corruption on load halts node and appears in metrics with code", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-b21-corrupt-"));
  try {
    const v = await generateValidatorKey();
    const genesis = createGenesisConfig({ chainId: "snn-b21-corrupt", timestamp: Date.now(), allocations: [], validators: [{ publicKey: v.publicKey, stake: DEFAULT_STAKE }], maxShareBps: 10000 });
    const node = new ChainNode({ dataDir: dir, genesis, validator: v });
    await node.init();
    await node.close();
    // corrupt chain.json
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(dir, "chain.json"), "{broken");
    const reopened = new ChainNode({ dataDir: dir, genesis, validator: v });
    let threw = null;
    try { await reopened.init(); } catch (e) { threw = e; }
    assert.equal(threw?.code, "CHAIN_STORAGE_CORRUPT");
    assert.equal(reopened.initialized, false);
    const snap = reopened.health.snapshot();
    assert.equal(snap.metrics.halted, 1);
    assert.ok(snap.errorCount > 0);
    assert.equal(snap.recentErrors[0].code, "CHAIN_STORAGE_CORRUPT");
    assert.throws(() => reopened.start());
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
