import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initNetwork } from "../node/tools.js";

test("B54: real sockets 3 nodes + miner", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-b54-sock-"));
  const nodeProcs = [];
  const minerProcRef = { p: null };
  try {
    // generate genesis + validator keys (plaintext) via initNetwork
    const netDir = join(dir, "net");
    mkdirSync(netDir, { recursive: true });
    const { genesis, validators } = await initNetwork(netDir, "snn-b54-sock", [], { count: 3, passphrase: null });
    // hybrid keys (shared shape; each node gets its own)
    const hybridKeys = [];
    for (let i = 0; i < 3; i++) {
      const { x25519 } = await import("@noble/curves/ed25519.js");
      const sk = x25519.utils.randomSecretKey();
      const pk = x25519.getPublicKey(sk);
      const mlkem = await import("../chain/pqc/mlkem768.js");
      const kem = mlkem.keygen();
      hybridKeys.push({ keys: { x25519PublicKey: Array.from(pk), mlkemPublicKey: Array.from(kem.publicKey) }, secret: { x25519SecretKey: Array.from(sk), mlkemSecretKey: Array.from(kem.secretKey) } });
    }
    // write genesis
    writeFileSync(join(netDir, "genesis.json"), JSON.stringify(genesis));
    // write validator keys
    validators.forEach((v, i) => {
      writeFileSync(join(netDir, `validator-${i + 1}.json`), JSON.stringify(v));
    });

    const helperPath = join(process.cwd(), "tests", "b54-node-helper.mjs");

    const readyPromises = [];
    for (let i = 0; i < 3; i++) {
      const dataDir = join(dir, `node-${i + 1}`);
      mkdirSync(dataDir, { recursive: true });
      const hkPath = join(dir, `hybrid-${i}.json`);
      // convert arrays to base64? helper expects arrays; coerce in helper? helper reads JSON and passes. ChainNode hybridTransport uses keys objects; arrays not buffers. Need buffers. Simpler: pass hybridTransport undefined and rely on /submit-share unsealed rejection? Miner seals only if /hybrid-identity available. Without keys, miner sends unsealed -> node rejects. So enable keys but convert arrays to Uint8Array in helper.
      writeFileSync(hkPath, JSON.stringify(hybridKeys[i]));
      const env = {
        ...process.env,
        B54_DATA_DIR: dataDir,
        B54_GENESIS: join(netDir, "genesis.json"),
        B54_VALIDATOR_KEY: join(netDir, `validator-${i + 1}.json`),
        B54_HYBRID_KEYS: hkPath,
      };
      const proc = spawn(process.execPath, [helperPath], { env, stdio: ["ignore", "pipe", "pipe"] });
      nodeProcs.push(proc);
      readyPromises.push(new Promise((resolve, reject) => {
        let buf = "";
        const onData = (d) => {
          buf += d.toString();
          const lines = buf.split("\n");
          for (const line of lines) {
            const t = line.trim();
            if (!t) continue;
            try {
              const j = JSON.parse(t);
              if (j.event === "ready") { proc.stdout.off("data", onData); resolve(j); return; }
            } catch {}
          }
        };
        proc.stdout.on("data", onData);
        proc.on("exit", (code) => reject(new Error(`node ${i} exited ${code}`)));
        setTimeout(() => reject(new Error(`node ${i} ready timeout`)), 30000);
      }));
    }

    const readies = await Promise.all(readyPromises);
    const urls = readies.map((r) => r.url);

    // spawn miner once
    const minerProc = spawn(process.execPath, [
      join(process.cwd(), "tools", "snn-miner.mjs"),
      "--peers", urls.join(","),
      "--once",
      "--threads", "1",
    ], { stdio: ["ignore", "pipe", "pipe"] });
    minerProcRef.p = minerProc;

    let minerOut = "";
    minerProc.stdout.on("data", (d) => { minerOut += d.toString(); });
    let minerErr = "";
    minerProc.stderr.on("data", (d) => { minerErr += d.toString(); });

    const minerExit = new Promise((resolve) => minerProc.on("exit", resolve));
    await Promise.race([minerExit, new Promise((r) => setTimeout(r, 60000))]);

    // at least one share-accepted or found event
    assert.ok(
      minerOut.includes("share-accepted") || minerOut.includes("\"event\":\"found\"") || minerOut.includes("found"),
      `miner produced no accepted share: ${minerOut}\n${minerErr}`
    );

    // failover: kill first node, others still respond
    try { nodeProcs[0].kill("SIGTERM"); } catch {}
    await new Promise((r) => setTimeout(r, 500));
    // check a surviving node responds
    const res = await fetch(urls[1] + "/healthz").catch(() => null);
    // healthz may not exist? createHttpServer has /healthz yes
    assert.ok(res !== null, "surviving node unresponsive after failover");
  } finally {
    for (const p of nodeProcs) { try { p.kill("SIGTERM"); } catch {} }
    if (minerProcRef.p) { try { minerProcRef.p.kill("SIGTERM"); } catch {} }
    // Wait for child processes to release file handles before removing the
    // temporary tree; otherwise rmSync can race and fail with ENOTEMPTY.
    await Promise.all(nodeProcs.map((p) => new Promise((resolve) => {
      if (p.exitCode !== null || p.signalCode) resolve();
      else p.once("exit", resolve);
      setTimeout(resolve, 5000);
    })));
    if (minerProcRef.p) {
      await new Promise((resolve) => {
        if (minerProcRef.p.exitCode !== null || minerProcRef.p.signalCode) resolve();
        else minerProcRef.p.once("exit", resolve);
        setTimeout(resolve, 5000);
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
