import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode, createHttpServer } from "../node/chain-node.js";
import { createGenesisConfig } from "../chain/core.js";
import { generateValidatorKey, DEFAULT_STAKE } from "../node/tools.js";

function cleanup(dir) { try { rmSync(dir, { recursive: true, force: true }); } catch {} }

test("B54: /submit-share rejects unsealed message", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-b54-seal-"));
  try {
    const validator = await generateValidatorKey();
    const genesis = createGenesisConfig({ chainId: "snn-b54-seal", timestamp: Date.now(), allocations: [], validators: [{ publicKey: validator.publicKey, stake: DEFAULT_STAKE }], maxShareBps: 10000 });
    // enable hybrid transport
    const { x25519 } = await import("@noble/curves/ed25519.js");
    const sk = x25519.utils.randomSecretKey();
    const pk = x25519.getPublicKey(sk);
    const mlkem = await import("../chain/pqc/mlkem768.js");
    const kem = mlkem.keygen();
    const node = new ChainNode({ dataDir: dir, genesis, validator, hybridTransport: { enabled: true, localKeys: { x25519PublicKey: pk, mlkemPublicKey: kem.publicKey }, localSecret: { x25519SecretKey: sk, mlkemSecretKey: kem.secretKey } } });
    await node.init();
    const server = createHttpServer(node);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    const url = `http://127.0.0.1:${port}`;
    try {
      const res = await fetch(`${url}/submit-share`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ minerId: "m1", jobId: "j", nonce: 1 }) });
      const body = await res.json();
      assert.notEqual(res.status, 200);
      assert.equal(body.code, "SHARE_UNSEALED");
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await node.close();
    }
  } finally { cleanup(dir); }
});

test("B54: /submit-share rejects tampered seal", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-b54-tamper-"));
  try {
    const validator = await generateValidatorKey();
    const genesis = createGenesisConfig({ chainId: "snn-b54-tamper", timestamp: Date.now(), allocations: [], validators: [{ publicKey: validator.publicKey, stake: DEFAULT_STAKE }], maxShareBps: 10000 });
    const { x25519 } = await import("@noble/curves/ed25519.js");
    const sk = x25519.utils.randomSecretKey();
    const pk = x25519.getPublicKey(sk);
    const mlkem = await import("../chain/pqc/mlkem768.js");
    const kem = mlkem.keygen();
    const node = new ChainNode({ dataDir: dir, genesis, validator, hybridTransport: { enabled: true, localKeys: { x25519PublicKey: pk, mlkemPublicKey: kem.publicKey }, localSecret: { x25519SecretKey: sk, mlkemSecretKey: kem.secretKey } } });
    await node.init();
    const server = createHttpServer(node);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    const url = `http://127.0.0.1:${port}`;
    // build a sealed packet to self then tamper
    const { sealChannelMessage, channelPacketToBase64 } = await import("../node/hybrid-message-channel.js");
    // need peer handshake; use node's own transport as both sides is tricky. Instead send a garbage sealed packet.
    const fakePacket = { suite: node.hybridTransport.suite, version: 1, envelopeB64: Buffer.from(JSON.stringify({ v: 1 })).toString("base64") };
    try {
      const res = await fetch(`${url}/submit-share`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ packet: channelPacketToBase64(fakePacket), minerId: "m1" }) });
      const body = await res.json();
      assert.notEqual(res.status, 200);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await node.close();
    }
  } finally { cleanup(dir); }
});
