import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const serverScript = `
import { ChainNode, createHttpServer } from ${JSON.stringify("file://" + join(process.cwd(), "node", "node.js"))};
import { createGenesisConfig } from ${JSON.stringify("file://" + join(process.cwd(), "chain", "core.js"))};
import { generateValidatorKey, DEFAULT_STAKE } from ${JSON.stringify("file://" + join(process.cwd(), "node", "tools.js"))};
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "b47-e2e-"));
const keys = [];
for (let i=0;i<2;i++) keys.push(await generateValidatorKey());
const genesis = createGenesisConfig({ chainId:"b47-e2e", timestamp: Date.now()-60000, allocations:[], validators: keys.map(k=>({publicKey:k.publicKey, stake:DEFAULT_STAKE})), maxShareBps:4000, rules:"hybrid-v1", powTarget:"0000"+ "f".repeat(60) });
const { pathToFileURL } = await import("node:url");
const { x25519 } = await import(pathToFileURL(join(process.cwd(), "node_modules/@noble/curves/ed25519.js")).href);
const mlkem = await import(pathToFileURL(join(process.cwd(), "chain/pqc/mlkem768.js")).href);
const sk = x25519.utils.randomSecretKey();
const pk = x25519.getPublicKey(sk);
const kem = mlkem.keygen();
const localKeys = { x25519PublicKey: pk, mlkemPublicKey: kem.publicKey };
const localSecret = { x25519SecretKey: sk, mlkemSecretKey: kem.secretKey };
const { HybridPeerTransport } = await import(pathToFileURL(join(process.cwd(), "node/hybrid-mining-transport.js")).href);
const hybridTransport = new HybridPeerTransport({ localKeys, localSecret, dataDir: dir });
const node = new ChainNode({ dataDir: dir, genesis, hybridTransport });
await node.init();
const server = createHttpServer(node);
await new Promise((r)=>server.listen(0,"127.0.0.1",r));
console.log(JSON.stringify({ event:"ready", port: server.address().port }));
// keep running
await new Promise((r)=>setTimeout(r, 15000));
console.log(JSON.stringify({ event:"stats", rejectedShares: node.rejectedShares ?? 0 }));
server.close();
await node.close();
process.exit(0);
`;

test("B47 e2e: miner submits share to node over HTTP", async () => {
  const dir = mkdtempSync(join(tmpdir(), "b47-e2e-test-"));
  const scriptPath = join(dir, "server.mjs");
  writeFileSync(scriptPath, serverScript);
  const server = spawn(process.execPath, [scriptPath], { cwd: process.cwd(), stdio: ["ignore","pipe","pipe"] });
  let readyPort = null;
  let serverStdout = "";
  server.stderr.on("data", (d) => { console.error("SRVERR:", d.toString()); });
  server.stdout.on("data", (d) => {
    const s = d.toString();
    serverStdout += s;
    for (const line of s.split(/\\n/)) {
      try {
        const j = JSON.parse(line);
        if (j.event === "ready") readyPort = j.port;
      } catch {}
    }
  });
  // wait for ready with timeout
  await new Promise((resolve, reject) => {
    const iv = setInterval(() => {
      if (readyPort) { clearInterval(iv); resolve(); }
    }, 50);
    setTimeout(() => { clearInterval(iv); reject(new Error("server not ready")); }, 15000);
  });

  // run miner
  const miner = spawn(process.execPath, ["tools/snn-miner.mjs", "--peers", `http://127.0.0.1:${readyPort}`, "--once"], { cwd: process.cwd(), stdio: ["ignore","pipe","pipe"] });
  let minerOut = "";
  miner.stdout.on("data", (d) => { minerOut += d.toString(); });
  miner.stderr.on("data", (d) => { minerOut += d.toString(); });
  await new Promise((resolve) => miner.on("exit", resolve));

  // invalid share with retry
  let invBody = null;
  for (let i = 0; i < 20; i++) {
    try {
      const inv = await fetch(`http://127.0.0.1:${readyPort}/submit-share`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jobId: "bad", nonce: 99999999 }),
      });
      invBody = await inv.json();
      break;
    } catch (e) {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  assert.ok(invBody, "invalid share request failed");

  try { miner.kill(); } catch {}
  try { server.kill(); } catch {}

  assert.match(minerOut, /share-accepted/);
  assert.equal(invBody.accepted, false);
  rmSync(dir, { recursive: true, force: true });
});
