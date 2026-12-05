import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode, createHttpServer } from "../node/node.js";
import { DEFAULT_STAKE, generateValidatorKey } from "../node/tools.js";
import { createTlsIdentity } from "../node/tls.js";
import { applyCommitted, createGenesisConfig, voteMessage } from "../chain/core.js";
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

    // Build a short committed history so sync must replay more than one V2 state transition.
    for (let i = 0; i < 3; i++) {
      const proposed = await nodeA.assemble([]);
      const block = await certify(proposed, keys, genesis.chainId);
      const next = await applyCommitted(nodeA.state, block, nodeA.tip, genesis, nodeA.blocks);
      await nodeA.commitBlock(block, next);
    }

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
