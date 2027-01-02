import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initNetwork } from "../node/tools.js";
import { ChainNode, createHttpServer } from "../node/chain-node.js";
import { createTlsIdentity } from "../node/tls.js";
import { makeAccount, signedTransfer } from "./helpers.js";

function listen(server) { return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port))); }
function close(server) { return new Promise((resolve) => server.close(resolve)); }

test("B142: default path without hybrid transport still gossips", async () => {
  const dir = mkdtempSync(join(tmpdir(), "b142-default-"));
  try {
    const alice = await makeAccount("b142-default");
    const bob = await makeAccount("b142-default");
    const { genesis, validators } = await initNetwork(join(dir, "net"), "b142-default", [alice.address, bob.address]);
    const tls = createTlsIdentity("b142-default");
    const nodeA = new ChainNode({ dataDir: join(dir, "a"), genesis, validator: validators[0], tlsIdentity: { key: tls.key, cert: tls.cert } });
    const nodeB = new ChainNode({ dataDir: join(dir, "b"), genesis, tlsIdentity: { key: tls.key, cert: tls.cert } });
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
    await close(serverA); await close(serverB);
    await nodeA.close(); await nodeB.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});