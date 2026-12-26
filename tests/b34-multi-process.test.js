import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { HybridPeerTransport, channelPacketFromBase64 } from "../node/hybrid-mining-transport.js";

const transportModule = pathToFileURL(join(import.meta.dirname ?? "", "../node/hybrid-mining-transport.js")).href;

function runChild(index, parentKeys) {
  const source = `
    (async () => {
      const { pathToFileURL } = await import("node:url");
      const m = await import(${JSON.stringify(transportModule)});
      const makeKeys = async () => {
        const { x25519 } = await import("@noble/curves/ed25519.js");
        const sk = x25519.utils.randomSecretKey();
        const pk = x25519.getPublicKey(sk);
        const mlkemModule = ${JSON.stringify(pathToFileURL(join(import.meta.dirname ?? "", "../chain/pqc/mlkem768.js")).href)};
      const mlkem = await import(mlkemModule);
        const kem = mlkem.keygen();
        return { keys: { x25519PublicKey: pk, mlkemPublicKey: kem.publicKey }, secret: { x25519SecretKey: sk, mlkemSecretKey: kem.secretKey } };
      };
      const a = await makeKeys();
      const t = new m.HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret });
      const parentKeys = JSON.parse(process.env.PARENT_KEYS);
      t.handshake("PARENT", parentKeys);
      const minerId = "miner-" + ${index};
      const nonce = ${index} + 1;
      const msg = minerId + ":job1:" + nonce;
      const pkt = t.seal("PARENT", msg, { chainId: "c" });
      const b64 = m.channelPacketToBase64(pkt);
      console.log(JSON.stringify({ minerId, nonce, keys: a.keys, packetB64: b64 }));
    })().catch((e) => { console.error(e && e.stack ? e.stack : String(e)); process.exit(1); });
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", source], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, PARENT_KEYS: JSON.stringify(parentKeys) } });
    let stdout = ""; let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) { reject(new Error("child exited " + code + ": " + stderr)); return; }
      const line = stdout.trim().split("\\n").filter(Boolean).pop();
      try { resolve(JSON.parse(line)); } catch (e) { reject(new Error("bad child output: " + stdout + " " + stderr)); }
    });
  });
}

test("B34: multi-process mining proof (10+ real processes)", async () => {
  // Fail loudly if spawning is unavailable.
  const parentKeys = await (async () => {
    const { x25519 } = await import("@noble/curves/ed25519.js");
    const sk = x25519.utils.randomSecretKey();
    const pk = x25519.getPublicKey(sk);
    const mlkem = await import("../chain/pqc/mlkem768.js");
    const kem = mlkem.keygen();
    return { keys: { x25519PublicKey: pk, mlkemPublicKey: kem.publicKey }, secret: { x25519SecretKey: sk, mlkemSecretKey: kem.secretKey } };
  })();
  const children = [];
  for (let i = 0; i < 10; i++) children.push(await runChild(i, parentKeys.keys));
  assert.equal(children.length, 10);

  // Parent transport opens each sealed share with hybrid encryption.
  const parent = new HybridPeerTransport({ localKeys: parentKeys.keys, localSecret: parentKeys.secret });

  const accepted = [];
  for (const c of children) {
    parent.handshake(c.minerId, c.keys);
    const pkt = channelPacketFromBase64(c.packetB64);
    const opened = parent.open(c.minerId, pkt, { chainId: "c" });
    const text = new TextDecoder().decode(opened);
    assert.equal(text, `${c.minerId}:job1:${c.nonce}`);
    accepted.push(c.minerId);
  }
  assert.equal(accepted.length, 10);
  // no cherry-pick: distinct miners
  assert.equal(new Set(accepted).size, 10);
});
