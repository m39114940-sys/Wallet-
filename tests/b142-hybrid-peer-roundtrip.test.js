import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initNetwork } from "../node/tools.js";
import { ChainNode, createHttpServer } from "../node/chain-node.js";
import { createTlsIdentity } from "../node/tls.js";
import { makeAccount, signedTransfer } from "./helpers.js";

async function makeKeys() {
  const { x25519 } = await import("@noble/curves/ed25519.js");
  const sk = x25519.utils.randomSecretKey();
  const pk = x25519.getPublicKey(sk);
  const mlkem = await import("../chain/pqc/mlkem768.js");
  const kem = mlkem.keygen();
  return { keys: { x25519PublicKey: pk, mlkemPublicKey: kem.publicKey }, secret: { x25519SecretKey: sk, mlkemSecretKey: kem.secretKey } };
}

function listen(server) { return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port))); }
function close(server) { return new Promise((resolve) => server.close(resolve)); }

test("B142: hybrid peer message round trip on real transport", async () => {
  const dir = mkdtempSync(join(tmpdir(), "b142-rt-"));
  try {
    const alice = await makeAccount("b142-rt");
    const bob = await makeAccount("b142-rt");
    const { genesis, validators } = await initNetwork(join(dir, "net"), "b142-rt", [alice.address, bob.address]);
    const tls = createTlsIdentity("b142-rt");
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
    await close(serverA); await close(serverB);
    await nodeA.close(); await nodeB.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});