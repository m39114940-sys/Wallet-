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

test("relay CLI starts the real HTTPS service with an encrypted relay identity and no validator key", { skip: process.platform === "win32" }, async () => {
  const { spawn, spawnSync } = await import("node:child_process");
  const { writeFileSync } = await import("node:fs");
  const { createServer } = await import("node:net");
  const { fileURLToPath } = await import("node:url");

  const dir = mkdtempSync(join(tmpdir(), "snn-relay-cli-"));
  const passphrase = "relay-cli-test-passphrase";
  let child;
  let portServer;
  try {
    const netDir = join(dir, "net");
    const { genesis } = await initNetwork(netDir, CHAIN, [ADDRESS]);
    const genesisPath = join(netDir, "genesis.json");
    const identityPath = join(netDir, "relay-identity.json");
    const trustPath = join(netDir, "trust.json");
    writeFileSync(trustPath, "[]", { mode: 0o600 });

    const toolsPath = fileURLToPath(new URL("../node/tools.js", import.meta.url));
    const identityResult = spawnSync(process.execPath, [toolsPath, "relay-identity", identityPath], {
      encoding: "utf8",
      env: { ...process.env, SNN_IDENTITY_PASSPHRASE: passphrase },
      timeout: 10_000,
    });
    assert.equal(identityResult.status, 0, identityResult.stderr);
    assert.ok(genesis.validators.length > 0);

    portServer = createServer();
    await new Promise((resolve, reject) => {
      portServer.once("error", reject);
      portServer.listen(0, "127.0.0.1", resolve);
    });
    const port = portServer.address().port;
    await new Promise((resolve) => portServer.close(resolve));
    portServer = null;

    const cliPath = fileURLToPath(new URL("../node/cli.js", import.meta.url));
    child = spawn(process.execPath, [
      cliPath, "--mode", "relay", "--host", "127.0.0.1", "--port", String(port),
      "--data", join(dir, "relay-data"), "--genesis", genesisPath,
      "--identity", identityPath, "--trust", trustPath,
    ], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, SNN_IDENTITY_PASSPHRASE: passphrase },
    });

    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const ready = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`relay CLI did not become ready; stdout=${stdout}; stderr=${stderr}`)), 10_000);
      const onExit = (code, signal) => {
        clearTimeout(timeout);
        reject(new Error(`relay CLI exited before ready (code=${code}, signal=${signal}); stderr=${stderr}`));
      };
      child.once("exit", onExit);
      const pollOutput = () => {
        const line = stdout.split("\n").find((entry) => {
          try { return JSON.parse(entry).event === "ready"; } catch { return false; }
        });
        if (!line) return;
        clearTimeout(timeout);
        child.off("exit", onExit);
        resolve(JSON.parse(line));
      };
      child.stdout.on("data", pollOutput);
      pollOutput();
    });
    assert.equal(ready.event, "ready");
    assert.equal(ready.height, 0);
    assert.ok(ready.url.startsWith("https://127.0.0.1:"), ready.url);

    child.kill("SIGTERM");
    const exit = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("relay CLI did not shut down after SIGTERM")), 5_000);
      child.once("exit", (code, signal) => {
        clearTimeout(timeout);
        resolve({ code, signal });
      });
    });
    assert.ok(process.platform === "win32" || exit.code === 0, stderr);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await new Promise((resolve) => child.once("exit", resolve));
    }
    if (portServer?.listening) await new Promise((resolve) => portServer.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});


test("running nodes periodically synchronize with their configured peers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-relay-periodic-sync-"));
  const { genesis } = await initNetwork(join(dir, "net"), CHAIN, [ADDRESS]);
  const relay = await createRelay("relay", genesis, dir);
  let syncRounds = 0;
  try {
    await relay.node.init();
    relay.node.syncIntervalMs = 20;
    relay.node.syncFromPeers = async () => { syncRounds += 1; };
    relay.node.start();
    await new Promise((resolve) => setTimeout(resolve, 80));
    relay.node.stop();
    assert.ok(syncRounds >= 1, "periodic sync should run while the node is started");
  } finally {
    relay.node.stop();
    if (relay.node.storageLock.token !== null) await relay.node.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
