import { test } from "node:test";
import assert from "node:assert/strict";
import https from "node:https";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode, createHttpServer } from "../node/node.js";
import { DEFAULT_STAKE, generateValidatorKey } from "../node/tools.js";
import { createTlsIdentity } from "../node/tls.js";
import { applyCommitted, attachStateRoot, buildBlock, createGenesisConfig, voteMessage, withWork } from "../chain/core.js";
import { signText } from "../chain/crypto.js";
import { compositeStateRootV2 } from "../chain/stateroot-v2.js";

const T0 = 1_700_000_000;
const EASY = "f".repeat(64);

async function setup() {
  const keys = [];
  for (let i = 0; i < 4; i++) keys.push(await generateValidatorKey());
  const tls = createTlsIdentity("snn-v2-peer-sync");
  const genesis = createGenesisConfig({
    chainId: "snn-state-root-v2-peer-sync-test",
    timestamp: T0,
    allocations: [],
    validators: keys.map((key, index) => ({
      publicKey: key.publicKey,
      stake: DEFAULT_STAKE,
      tlsFingerprint: index === 0 ? tls.fingerprint : null,
    })),
    maxShareBps: 4000,
    rules: "hybrid-v1",
    powTarget: EASY,
    stateRootVersion: 2,
  });
  return { genesis, keys, tls };
}

async function certify(block, keys, chainId) {
  const signatures = [];
  for (const key of keys.slice(0, 3)) {
    signatures.push({
      validator: key.publicKey,
      signature: await signText(
        key.privateKeyDer,
        voteMessage(chainId, "precommit", block.height, 0, block.hash),
      ),
    });
  }
  return { ...block, certificate: { round: 0, signatures } };
}


async function commitEmptyAt(node, keys, genesis, timestamp) {
  const proposed = buildBlock({
    height: node.tip.height + 1,
    timestamp,
    prevHash: node.tip.hash,
    txs: [],
  });
  const sealed = await attachStateRoot(node.state, proposed, node.tip, genesis, node.blocks);
  const mined = withWork(sealed, genesis, node.tip);
  const block = await certify(mined, keys, genesis.chainId);
  const next = await applyCommitted(node.state, block, node.tip, genesis, node.blocks);
  await node.commitBlock(block, next);
}

async function appendEmptyBlocks(node, keys, genesis, count) {
  for (let i = 0; i < count; i++) {
    const proposed = await node.assemble([]);
    const block = await certify(proposed, keys, genesis.chainId);
    const next = await applyCommitted(node.state, block, node.tip, genesis, node.blocks);
    await node.commitBlock(block, next);
  }
}

test("V2 peer sync adopts a multi-block certified chain and reconstructs the identical composite root", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "snn-v2-sync-a-"));
  const dirB = mkdtempSync(join(tmpdir(), "snn-v2-sync-b-"));
  let nodeA;
  let nodeB;
  let server;
  try {
    const { genesis, keys, tls } = await setup();
    nodeA = new ChainNode({ dataDir: dirA, genesis });
    nodeB = new ChainNode({
      dataDir: dirB,
      genesis,
      tlsIdentity: { key: tls.key, cert: tls.cert },
    });
    await nodeA.init();
    await nodeB.init();
    await appendEmptyBlocks(nodeA, keys, genesis, 3);

    server = createHttpServer(nodeA, { key: tls.key, cert: tls.cert });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const peerUrl = `https://127.0.0.1:${server.address().port}`;
    nodeB.allowed.add(peerUrl);
    nodeB.pins = new Set([tls.fingerprint]);

    const result = await nodeB.sync(peerUrl);
    assert.equal(result.adopted, true);
    assert.equal(nodeB.tip.height, 3);
    assert.equal(nodeB.tip.hash, nodeA.tip.hash);
    assert.equal(nodeB.tip.stateRoot, nodeA.tip.stateRoot);

    const rootA = compositeStateRootV2(
      nodeA.state.ledger, nodeA.state.stakes, nodeA.state.jailed, nodeA.state.evm.root(),
    );
    const rootB = compositeStateRootV2(
      nodeB.state.ledger, nodeB.state.stakes, nodeB.state.jailed, nodeB.state.evm.root(),
    );
    assert.equal(rootB, rootA);
    assert.equal(rootB, nodeB.tip.stateRoot);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (nodeA) await nodeA.close();
    if (nodeB) await nodeB.close();
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test("V2 peer sync preserves local state after a mid-sync peer failure and succeeds on retry", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "snn-v2-interrupted-a-"));
  const dirB = mkdtempSync(join(tmpdir(), "snn-v2-interrupted-b-"));
  let nodeA;
  let nodeB;
  let server;
  try {
    const { genesis, keys, tls } = await setup();
    nodeA = new ChainNode({ dataDir: dirA, genesis });
    nodeB = new ChainNode({ dataDir: dirB, genesis });
    await nodeA.init();
    await nodeB.init();
    await appendEmptyBlocks(nodeA, keys, genesis, 201);

    let interruptSecondPage = true;
    server = https.createServer(
      { key: tls.key, cert: tls.cert, requestCert: true, rejectUnauthorized: false },
      (req, res) => {
        const url = new URL(req.url, "https://peer.invalid");
        if (url.pathname !== "/blocks") {
          res.writeHead(404).end();
          return;
        }
        const from = Number(url.searchParams.get("from") ?? 0);
        const limit = Number(url.searchParams.get("limit") ?? 200);
        if (from >= 200 && interruptSecondPage) {
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "simulated peer interruption" }));
          return;
        }
        const page = nodeA.blocksFrom(from, limit);
        const body = JSON.stringify(page);
        res.writeHead(200, {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        });
        res.end(body);
      },
    );
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const peerUrl = `https://127.0.0.1:${server.address().port}`;
    nodeB.allowed.add(peerUrl);
    nodeB.pins = new Set([tls.fingerprint]);

    const originalBlocks = nodeB.blocks;
    const originalState = nodeB.state;
    await assert.rejects(nodeB.sync(peerUrl), { code: "SYNC_FAILED" });
    assert.equal(nodeB.blocks, originalBlocks, "failed sync cannot replace the local block array");
    assert.equal(nodeB.state, originalState, "failed sync cannot publish a partial replayed state");
    assert.equal(nodeB.tip.height, 0, "the local tip remains at genesis after interruption");

    interruptSecondPage = false;
    const retried = await nodeB.sync(peerUrl);
    assert.equal(retried.adopted, true);
    assert.equal(nodeB.tip.height, 201);
    assert.equal(nodeB.tip.hash, nodeA.tip.hash);
    assert.equal(nodeB.tip.stateRoot, nodeA.tip.stateRoot);
    assert.equal(
      compositeStateRootV2(nodeB.state.ledger, nodeB.state.stakes, nodeB.state.jailed, nodeB.state.evm.root()),
      nodeA.tip.stateRoot,
      "the retried peer sync reconstructs the certified V2 root",
    );
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (nodeA) await nodeA.close();
    if (nodeB) await nodeB.close();
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});


test("V2 validator fails closed before persisting a peer chain that conflicts with its durable lock", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "snn-v2-lock-peer-"));
  const dirB = mkdtempSync(join(tmpdir(), "snn-v2-lock-local-"));
  let nodeA;
  let nodeB;
  let server;
  try {
    const { genesis, keys, tls } = await setup();
    nodeA = new ChainNode({ dataDir: dirA, genesis });
    nodeB = new ChainNode({
      dataDir: dirB,
      genesis,
      validator: keys[3],
      tlsIdentity: { key: tls.key, cert: tls.cert },
    });
    await nodeA.init();
    await nodeB.init();

    const lockedHash = "a".repeat(64);
    const polka = [];
    for (const key of keys.slice(1, 4)) {
      polka.push({
        validator: key.publicKey,
        signature: await signText(
          key.privateKeyDer,
          voteMessage(genesis.chainId, "prevote", 1, 0, lockedHash),
        ),
      });
    }
    nodeB.consensusSafety.setLock(1, 0, { height: 1, hash: lockedHash, txs: [] }, polka);
    await nodeB.close();
    nodeB = new ChainNode({
      dataDir: dirB,
      genesis,
      validator: keys[3],
      tlsIdentity: { key: tls.key, cert: tls.cert },
    });
    await nodeB.init();
    assert.equal(nodeB.consensusSafety.state.lock.hash, lockedHash, "the conflicting lock survives validator restart");

    await commitEmptyAt(nodeA, keys, genesis, T0 + 1);

    server = createHttpServer(nodeA, { key: tls.key, cert: tls.cert });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const peerUrl = `https://127.0.0.1:${server.address().port}`;
    nodeB.allowed.add(peerUrl);
    nodeB.pins = new Set([tls.fingerprint]);

    const localBlocks = nodeB.blocks;
    await assert.rejects(nodeB.sync(peerUrl), { code: "CONSENSUS_LOCK_CONFLICT" });
    assert.equal(nodeB.blocks, localBlocks, "the conflicting candidate is rejected before chain persistence");
    assert.equal(nodeB.tip.height, 0);
    assert.equal(nodeB.consensusSafety.state.lock.hash, lockedHash);
    assert.notEqual(nodeB.storageFault, null, "the validator enters fail-stop state");
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (nodeA) await nodeA.close();
    if (nodeB) await nodeB.close();
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test("three V2 nodes converge after syncing from different starting heights", async () => {
  const dirs = [0, 1, 2].map((i) => mkdtempSync(join(tmpdir(), `snn-v2-converge-${i}-`)));
  const nodes = [];
  let server;
  try {
    const { genesis, keys, tls } = await setup();
    const tlsIdentity = { key: tls.key, cert: tls.cert };
    const nodeA = new ChainNode({ dataDir: dirs[0], genesis });
    const nodeB = new ChainNode({ dataDir: dirs[1], genesis, tlsIdentity });
    const nodeC = new ChainNode({ dataDir: dirs[2], genesis, tlsIdentity });
    nodes.push(nodeA, nodeB, nodeC);
    await Promise.all(nodes.map((node) => node.init()));

    await appendEmptyBlocks(nodeA, keys, genesis, 2);
    server = createHttpServer(nodeA, tlsIdentity);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const peerUrl = `https://127.0.0.1:${server.address().port}`;
    for (const node of [nodeB, nodeC]) {
      node.allowed.add(peerUrl);
      node.pins = new Set([tls.fingerprint]);
    }

    const firstSync = await nodeB.sync(peerUrl);
    assert.equal(firstSync.adopted, true);
    assert.equal(nodeB.tip.height, 2);
    assert.equal(nodeC.tip.height, 0, "the third node intentionally remains behind");

    await appendEmptyBlocks(nodeA, keys, genesis, 2);
    const [catchUpB, firstSyncC] = await Promise.all([
      nodeB.sync(peerUrl),
      nodeC.sync(peerUrl),
    ]);
    assert.equal(catchUpB.adopted, true);
    assert.equal(firstSyncC.adopted, true);
    assert.deepEqual(nodes.map((node) => node.tip.height), [4, 4, 4]);

    const roots = nodes.map((node) =>
      compositeStateRootV2(node.state.ledger, node.state.stakes, node.state.jailed, node.state.evm.root()),
    );
    assert.equal(new Set(roots).size, 1, "all three independently replayed nodes converge to one V2 root");
    assert.equal(roots[0], nodeA.tip.stateRoot);
    assert.deepEqual(nodes.map((node) => node.tip.hash), [nodeA.tip.hash, nodeA.tip.hash, nodeA.tip.hash]);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    await Promise.all(nodes.map((node) => node.close()));
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }
});


test("V2 peer sync refuses a longer fork that rewrites a locally committed block", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "snn-v2-fork-peer-"));
  const dirB = mkdtempSync(join(tmpdir(), "snn-v2-fork-local-"));
  let nodeA;
  let nodeB;
  let server;
  try {
    const { genesis, keys, tls } = await setup();
    nodeA = new ChainNode({ dataDir: dirA, genesis });
    nodeB = new ChainNode({
      dataDir: dirB,
      genesis,
      tlsIdentity: { key: tls.key, cert: tls.cert },
    });
    await nodeA.init();
    await nodeB.init();

    // Both histories share Genesis but deliberately commit different valid height-1 blocks.
    await commitEmptyAt(nodeB, keys, genesis, T0 + 1);
    await commitEmptyAt(nodeA, keys, genesis, T0 + 2);
    await commitEmptyAt(nodeA, keys, genesis, T0 + 3);

    server = createHttpServer(nodeA, { key: tls.key, cert: tls.cert });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const peerUrl = `https://127.0.0.1:${server.address().port}`;
    nodeB.allowed.add(peerUrl);
    nodeB.pins = new Set([tls.fingerprint]);

    const localBlocks = nodeB.blocks;
    const localState = nodeB.state;
    const localHash = nodeB.tip.hash;
    await assert.rejects(nodeB.sync(peerUrl), { code: "REORG_BELOW_COMMITTED" });
    assert.equal(nodeB.blocks, localBlocks, "a conflicting peer cannot replace the committed local history");
    assert.equal(nodeB.state, localState, "a conflicting peer cannot replace the local state");
    assert.equal(nodeB.tip.height, 1);
    assert.equal(nodeB.tip.hash, localHash);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (nodeA) await nodeA.close();
    if (nodeB) await nodeB.close();
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});


test("V2 validator refuses a locally committed block that conflicts with its durable lock before persistence", async () => {
  const { genesis, keys } = await setup();
  const lockedHash = "a".repeat(64);
  const polka = [];
  for (const key of keys.slice(1, 4)) {
    polka.push({
      validator: key.publicKey,
      signature: await signText(
        key.privateKeyDer,
        voteMessage(genesis.chainId, "prevote", 1, 0, lockedHash),
      ),
    });
  }

  for (const storage of ["json", "log"]) {
    const dir = mkdtempSync(join(tmpdir(), `snn-v2-local-lock-${storage}-`));
    let node;
    try {
      node = new ChainNode({ dataDir: dir, genesis, validator: keys[3], storage });
      await node.init();
      node.consensusSafety.setLock(1, 0, { height: 1, hash: lockedHash, txs: [] }, polka);

      const competing = new ChainNode({ dataDir: mkdtempSync(join(tmpdir(), "snn-v2-local-candidate-")), genesis });
      try {
        await competing.init();
        await commitEmptyAt(competing, keys, genesis, T0 + 1);
        const localBlocks = node.blocks;
        const localState = node.state;
        const conflictingBlock = competing.tip;
        const conflictingState = competing.state;

        await assert.rejects(
          node.commitBlock(conflictingBlock, conflictingState),
          { code: "CONSENSUS_LOCK_CONFLICT" },
        );
        assert.equal(node.blocks, localBlocks, `${storage}: local block array is unchanged`);
        assert.equal(node.state, localState, `${storage}: in-memory state is unchanged`);
        assert.equal(node.tip.height, 0, `${storage}: committed tip remains at Genesis`);
        assert.notEqual(node.storageFault, null, `${storage}: validator enters fail-stop state`);
      } finally {
        await competing.close();
        rmSync(competing.dataDir, { recursive: true, force: true });
      }

      await node.close();
      node = new ChainNode({ dataDir: dir, genesis, validator: keys[3], storage });
      await node.init();
      assert.equal(node.tip.height, 0, `${storage}: conflicting block was not persisted`);
      assert.equal(node.consensusSafety.state.lock.hash, lockedHash, `${storage}: durable lock survives restart`);
    } finally {
      if (node) await node.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
