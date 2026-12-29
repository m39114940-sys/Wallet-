import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";
import { initNetwork } from "../node/tools.js";
import { makeAccount, signedTransfer } from "../tests/helpers.js";
import { fetchAccount, fetchNodeStatus, submitTransfer } from "../js/node-client.js";

const CLI = fileURLToPath(new URL("../node/cli.js", import.meta.url));
const CHAIN = "snn-soak-multi-node";
const PASS = "soak-test-passphrase";
const ROUND_MS = "1000";
const LOSS = "0.02";
const BURST = 12;
const COUNTS = process.argv.includes("--nodes")
  ? [Number(process.argv[process.argv.indexOf("--nodes") + 1])]
  : [5, 10];

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(predicate, label, timeoutMs = 300_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch {
      // Node may be busy or not ready yet.
    }
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function terminate(child, timeoutMs = 10_000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    child.once("exit", () => { clearTimeout(timer); resolve(true); });
  });
  try { child.kill("SIGTERM"); } catch {}
  const ok = await exited;
  if (!ok && child.exitCode === null && child.signalCode === null) {
    try { child.kill("SIGKILL"); } catch {}
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 5_000);
      child.once("exit", () => { clearTimeout(timer); resolve(); });
    });
  }
}

async function waitForPortRelease(api, timeoutMs = 10_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try { await fetchNodeStatus(api); } catch { return; }
    await sleep(250);
  }
  throw new Error("timed out waiting for wallet API port release");
}

async function runScenario(nodeCount) {
  const dir = mkdtempSync(join(tmpdir(), `snn-soak-${nodeCount}-`));
  const procs = [];
  let alice;
  let bob;
  let apis = [];
  try {
    alice = await makeAccount(CHAIN);
    bob = await makeAccount(CHAIN);
    await initNetwork(dir, CHAIN, [alice.address, bob.address], { passphrase: PASS, count: nodeCount });

    const ports = await Promise.all(Array.from({ length: nodeCount }, () => freePort()));
    const wallets = await Promise.all(Array.from({ length: nodeCount }, () => freePort()));
    const urls = ports.map((p) => `https://127.0.0.1:${p}`);
    apis = wallets.map((p) => (path, init) => fetch(`http://127.0.0.1:${p}${path}`, init));

    const spawnValidator = (i) => {
      const args = [CLI, "--port", String(ports[i]), "--data", join(dir, `v${i + 1}`), "--genesis", join(dir, "genesis.json"),
        "--validator-key", join(dir, `validator-${i + 1}.json`), "--round-ms", ROUND_MS, "--loss-rate", LOSS,
        "--wallet-api-port", String(wallets[i])];
      for (const p of urls.filter((_, j) => j !== i)) args.push("--peer", p);
      const child = spawn(process.execPath, args, {
        stdio: ["ignore", "ignore", "pipe"],
        env: { ...process.env, SNN_VALIDATOR_PASSPHRASE: PASS, SNN_ALLOW_TEST_FAULTS: "1" },
      });
      child.stderrLines = [];
      child.stderr.on("data", (d) => {
        const text = d.toString();
        for (const line of text.split(/\n/)) {
          if (line.length === 0) continue;
          child.stderrLines.push(line);
          if (child.stderrLines.length > 40) child.stderrLines.shift();
        }
      });
      procs[i] = child;
      return child;
    };

    for (let i = 0; i < nodeCount; i++) {
      spawnValidator(i);
      await waitFor(() => fetchNodeStatus(apis[i]), `wallet API on v${i + 1}`, 180_000);
      await sleep(10000);
    }

    const rssBefore = process.memoryUsage().rss;
    const initialHeights = await Promise.all(apis.map((api) => fetchNodeStatus(api).then((s) => s.height)));
    const baselineHeight = Math.max(...initialHeights);

    // Baseline transfer.
    await submitTransfer(apis[0], await signedTransfer(alice, bob.address, "1", 0));
    for (const api of apis) {
      await waitFor(async () => (await fetchAccount(api, alice.address)).nonce === 1, `baseline transfer on a node`, 600_000);
    }

    // Load burst.
    const loadStarted = Date.now();
    const initialLoadHeight = (await fetchNodeStatus(apis[0])).height;
    for (let n = 1; n <= BURST; n++) {
      const fromAlice = await signedTransfer(alice, bob.address, "1", n);
      const fromBob = await signedTransfer(bob, alice.address, "2", n - 1);
      for (const api of apis.slice(0, Math.min(3, apis.length))) {
        await submitTransfer(api, fromAlice).catch(() => {});
        await submitTransfer(api, fromBob).catch(() => {});
      }
      await waitFor(async () => (await fetchAccount(apis[0], alice.address)).nonce === n + 1, `burst transfer ${n}`, 240_000);
    }
    await waitFor(async () => (await fetchAccount(apis[0], bob.address)).nonce === BURST, "all bob transfers final", 240_000);
    const loadElapsedMs = Date.now() - loadStarted;
    const finalLoadHeight = (await fetchNodeStatus(apis[0])).height;
    const txCount = BURST * 2;
    const txPerSecond = txCount / (loadElapsedMs / 1000);
    const blocksPerSecond = (finalLoadHeight - initialLoadHeight) / (loadElapsedMs / 1000);

    // Replay canonical chain for expected balances.
    const canonical = JSON.parse(readFileSync(join(dir, "v1", "chain.json"), "utf8"));
    const genesis = JSON.parse(readFileSync(join(dir, "genesis.json"), "utf8"));
    const { genesisState, applyBlock } = await import("../chain/core.js");
    let replayed = genesisState(genesis);
    for (let i = 1; i < canonical.blocks.length; i += 1) {
      replayed = await applyBlock(replayed, canonical.blocks[i], canonical.blocks[i - 1], genesis, canonical.blocks.slice(0, i));
    }
    const expectedAlice = replayed.ledger.balanceOf(alice.address);
    const expectedBob = replayed.ledger.balanceOf(bob.address);

    for (const api of apis) {
      assert.equal((await fetchAccount(api, alice.address)).units, expectedAlice);
      assert.equal((await fetchAccount(api, bob.address)).units, expectedBob);
    }

    // Kill -9 one node and keep the rest advancing.
    const victimIndex = nodeCount - 1;
    const victimApi = apis[victimIndex];
    procs[victimIndex].kill("SIGKILL");
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 1_000);
      procs[victimIndex].once("exit", () => { clearTimeout(timer); resolve(); });
    });

    const postKillTransferNumber = BURST + 1;
    const postTx = await submitTransfer(apis[0], await signedTransfer(alice, bob.address, "1", postKillTransferNumber));
    assert.equal(postTx.status, "accepted");
    for (const api of apis.slice(0, nodeCount - 1)) {
      await waitFor(async () => (await fetchAccount(api, alice.address)).nonce === postKillTransferNumber + 1, `post-kill transfer on live node`, 240_000);
    }

    const liveTip = await fetchNodeStatus(apis[0]);
    const catchUpStarted = Date.now();
    await waitForPortRelease(victimApi, 15_000);
    try { rmSync(join(dir, `v${victimIndex + 1}`, ".snn-node-lock"), { recursive: true, force: true }); } catch {}
    spawnValidator(victimIndex);
    await waitFor(() => fetchNodeStatus(victimApi), `restarted v${victimIndex + 1}`, 180_000);
    const caughtUp = async () => {
      const st = await fetchNodeStatus(victimApi);
      const acctAlice = await fetchAccount(victimApi, alice.address);
      const acctBob = await fetchAccount(victimApi, bob.address);
      if (acctAlice.nonce !== postKillTransferNumber + 1 || acctBob.nonce !== BURST) return false;
      if (st.tipHash === liveTip.tipHash) return true;
      if (st.height === liveTip.height) return false;
      const chain = JSON.parse(readFileSync(join(dir, `v${victimIndex + 1}`, "chain.json"), "utf8"));
      const block = chain.blocks?.[liveTip.height];
      return block?.height === liveTip.height && block?.hash === liveTip.tipHash;
    };
    await waitFor(caughtUp, `v${victimIndex + 1} catches up after kill -9`, 300_000);
    const catchUpMs = Date.now() - catchUpStarted;

    assert.equal((await fetchAccount(victimApi, alice.address)).units, (await fetchAccount(apis[0], alice.address)).units);
    assert.equal((await fetchAccount(victimApi, bob.address)).units, (await fetchAccount(apis[0], bob.address)).units);

    // All live nodes plus recovered node share one tip.
    const statuses = await Promise.all([...apis.map((api) => fetchNodeStatus(api))]);
    assert.ok(statuses.every((s) => s.tipHash === statuses[0].tipHash), "all nodes share one tip after recovery");

    const rssAfter = process.memoryUsage().rss;

    return {
      nodeCount,
      pass: true,
      transfers: txCount + 1,
      txPerSecond: Number(txPerSecond.toFixed(3)),
      blocksPerSecond: Number(blocksPerSecond.toFixed(3)),
      loadElapsedMs,
      initialHeight: baselineHeight,
      finalHeight: finalLoadHeight,
      catchUpMs,
      rssBeforeBytes: rssBefore,
      rssAfterBytes: rssAfter,
      rssDeltaBytes: rssAfter - rssBefore,
      killSignal: "SIGKILL",
      recovered: true,
    };
  } catch (error) {
    for (const p of procs) {
      if (p) console.error(`v${procs.indexOf(p)+1}: exitCode=${p.exitCode} signalCode=${p.signalCode}`);
      if (p && p.stderrLines) console.error(`--- v${procs.indexOf(p)+1} stderr ---\n` + p.stderrLines.join("\n"));
    }
    for (let i = 0; i < apis.length; i++) {
      try {
        const acct = await fetchAccount(apis[i], alice.address);
        const st = await fetchNodeStatus(apis[i]);
        console.error(`node ${i + 1}: aliceNonce=${acct.nonce} height=${st.height} tip=${st.tipHash}`);
      } catch (e) {
        console.error(`node ${i + 1}: status error ${e && e.message ? e.message : e}`);
      }
    }
    return {
      nodeCount,
      pass: false,
      error: String(error && error.stack ? error.stack : error),
    };
  } finally {
    for (const p of procs) {
      if (!p) continue;
      try { p.kill("SIGKILL"); } catch {}
    }
    await sleep(500);
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

const results = [];
for (const count of COUNTS) {
  console.log(`\n=== soak scenario: ${count} nodes ===`);
  const result = await runScenario(count);
  results.push(result);
  console.log(JSON.stringify(result, null, 2));
}

const failed = results.filter((r) => !r.pass);
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
mkdirSync("evidence", { recursive: true });
const evidencePath = join("evidence", `soak-multi-node-${stamp}.json`);
const payload = {
  generatedAt: new Date().toISOString(),
  commit: null,
  command: "node scripts/soak-multi-node.mjs",
  results,
  pass: failed.length === 0,
};
try {
  const { execFileSync } = await import("node:child_process");
  payload.commit = execFileSync("git", ["rev-parse", "HEAD"]).toString().trim();
} catch {}
writeFileSync(evidencePath, JSON.stringify(payload, null, 2) + "\n");

console.log("\n=== soak summary ===");
for (const r of results) {
  console.log(`${r.nodeCount} nodes: ${r.pass ? "PASS" : "FAIL"} tx/s=${r.txPerSecond ?? "n/a"} blocks/s=${r.blocksPerSecond ?? "n/a"} catch-up=${r.catchUpMs ?? "n/a"}ms rssDelta=${r.rssDeltaBytes ?? "n/a"} bytes`);
}
console.log(`evidence: ${evidencePath}`);
if (failed.length > 0) process.exitCode = 1;
