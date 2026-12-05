// Standalone relays verify and forward the chain without holding validator signing keys.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ChainNode, createHttpServer } from "../node/node.js";
import { initNetwork } from "../node/tools.js";
import { createNodeIdentity } from "../node/identity.js";
import { createTlsIdentity } from "../node/tls.js";

const CHAIN = "snn-relay-mode-test";
const ADDRESS = "snn1" + "0".repeat(40);

async function createRelay(name, genesis, dataDir) {
  const identity = await createNodeIdentity();
  const tls = createTlsIdentity(`snn-relay-${name}`);
  return {
    identity,
    tls,
    node: new ChainNode({
      dataDir: join(dataDir, name),
      genesis,
      validator: null,
      tlsIdentity: { key: tls.key, cert: tls.cert },
      nodeIdentity: identity,
      trustedNodes: new Map(),
      selfUrl: null,
      log: () => {},
    }),
    server: null,
    url: null,
  };
}

async function listen(relay) {
  await relay.node.init();
  relay.server = createHttpServer(relay.node, { key: relay.tls.key, cert: relay.tls.cert });
  await new Promise((resolve) => relay.server.listen(0, "127.0.0.1", resolve));
  relay.url = `https://127.0.0.1:${relay.server.address().port}`;
  relay.node.selfUrl = relay.url;
  relay.node.peerBook.setSelf(relay.url);
}

test("two standalone relays authenticate, discover each other, and run verification without signing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-relay-network-"));
  const relays = [];
  try {
    const { genesis } = await initNetwork(join(dir, "net"), CHAIN, [ADDRESS]);
    const a = await createRelay("a", genesis, dir);
    const b = await createRelay("b", genesis, dir);
    relays.push(a, b);

    a.node.trustedNodes.set(b.identity.nodeId, {
      publicKey: b.identity.publicKey,
      tlsFingerprint: b.tls.fingerprint,
      url: null,
    });
    a.node.peerBook.trusted.set(b.identity.nodeId, a.node.trustedNodes.get(b.identity.nodeId));
    a.node.pins.add(b.tls.fingerprint);
    b.node.trustedNodes.set(a.identity.nodeId, {
      publicKey: a.identity.publicKey,
      tlsFingerprint: a.tls.fingerprint,
      url: null,
    });
    b.node.peerBook.trusted.set(a.identity.nodeId, b.node.trustedNodes.get(a.identity.nodeId));
    b.node.pins.add(a.tls.fingerprint);

    await listen(a);
    await listen(b);
    a.node.trustedNodes.get(b.identity.nodeId).url = b.url;
    await a.node.maintainPeers();

    assert.equal(a.node.peerBook.isActive(b.url), true);
    assert.equal(a.node.status().validator, false);
    assert.equal(a.node.consensus.keys, null);
    assert.equal(a.node.consensusSafety, undefined);
    await a.node.consensus.tick(); // validates the current height without producing a signature
    assert.equal(a.node.consensus.sent.size, 0);

    a.node.start();
    assert.doesNotThrow(() => a.node.stop());
  } finally {
    for (const relay of relays) {
      relay.node.stop();
      await new Promise((resolve) => relay.server ? relay.server.close(resolve) : resolve());
      if (relay.node.storageLock.token !== null) await relay.node.close();
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
