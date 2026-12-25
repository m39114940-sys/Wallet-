// End-to-end relay recovery with four real validator CLI processes.
// The relay is stopped while validators commit another block, then restarted from disk
// and must catch up through its configured, mutually trusted validator peers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { initNetwork } from "../node/tools.js";
import { createNodeIdentity, saveNodeIdentity } from "../node/identity.js";
import { createTlsIdentity, peerRequest } from "../node/tls.js";
import { makeAccount, signedTransfer } from "./helpers.js";

const CLI = fileURLToPath(new URL("../node/cli.js", import.meta.url));
const CHAIN = "snn-relay-four-validator";
const PASS = "relay-four-validator-test-passphrase";
const ROUND_MS = 3000;
const TIMEOUT_MS = 90_000;

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

function startProcess(args, env) {
  const child = spawn(process.execPath, args, {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...env },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const ready = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(
      `node did not become ready; stdout=${stdout}; stderr=${stderr}`,
    )), 15_000);
    const check = () => {
      for (const line of stdout.split("\n")) {
        try {
          const event = JSON.parse(line);
          if (event.event === "ready") {
            clearTimeout(timeout);
            resolve(event);
            return;
          }
        } catch { /* wait for a complete JSON line */ }
      }
    };
    child.stdout.on("data", check);
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timeout);
      reject(new Error(`node exited before ready (code=${code}, signal=${signal}); stderr=${stderr}`));
    });
    check();
  });
  return { child, ready, output: () => ({ stdout, stderr }) };
}

async function stopProcess(processHandle) {
  if (!processHandle || processHandle.child.exitCode !== null || processHandle.child.signalCode !== null) return;
  processHandle.child.kill("SIGTERM");
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("node did not stop after SIGTERM")), 8_000);
    processHandle.child.once("exit", (code, signal) => {
      clearTimeout(timeout);
      // Windows terminates SIGTERM-delivered processes with a non-zero status.
      if (process.platform === "win32" || code === 0 || signal) resolve();
      else reject(new Error(`node shutdown exit code ${code}; stderr=${processHandle.output().stderr}`));
    });
  });
}

async function waitFor(predicate, label, timeoutMs = TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await predicate();
      if (last) return last;
    } catch { /* node may be starting or reconnecting */ }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`timed out waiting for ${label}; last=${JSON.stringify(last)}`);
}

test("standalone relay rejoins four validators and catches up after an outage", { timeout: TIMEOUT_MS + 45_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-relay-four-validator-"));
  const children = [];
  let relayProcess;
  try {
    const netDir = join(dir, "network");
    const alice = await makeAccount(CHAIN);
    const bob = await makeAccount(CHAIN);
    const { validators } = await initNetwork(netDir, CHAIN, [alice.address, bob.address], { passphrase: PASS });
    const validatorPorts = await Promise.all([freePort(), freePort(), freePort(), freePort()]);
    const validatorUrls = validatorPorts.map((port) => `https://127.0.0.1:${port}`);
    const relayPort = await freePort();
    const relayUrl = `https://127.0.0.1:${relayPort}`;
    const relayIdentity = await createNodeIdentity();
    const relayTls = createTlsIdentity("snn-four-validator-relay");
    saveNodeIdentity(join(netDir, "relay-identity.json"), {
      ...relayIdentity,
      tls: { ...relayTls },
    }, PASS);

    const validatorIdentities = await Promise.all(validators.map(() => createNodeIdentity()));
    validatorIdentities.forEach((identity, index) => {
      saveNodeIdentity(join(netDir, `validator-node-${index + 1}.json`), identity, PASS);
      const trustPeers = [
        {
          nodeId: relayIdentity.nodeId,
          publicKey: relayIdentity.publicKey,
          tlsFingerprint: relayTls.fingerprint,
          url: relayUrl,
        },
        ...validators.map((validator, peerIndex) => ({
          nodeId: validatorIdentities[peerIndex].nodeId,
          publicKey: validatorIdentities[peerIndex].publicKey,
          tlsFingerprint: validator.tls.fingerprint,
          url: validatorUrls[peerIndex],
        })).filter((_, peerIndex) => peerIndex !== index),
      ];
      writeFileSync(join(netDir, `validator-trust-${index + 1}.json`), JSON.stringify(trustPeers), { mode: 0o600 });
    });
    const relayTrust = validators.map((validator, index) => ({
      nodeId: validatorIdentities[index].nodeId,
      publicKey: validatorIdentities[index].publicKey,
      tlsFingerprint: validator.tls.fingerprint,
      url: validatorUrls[index],
    }));
    writeFileSync(join(netDir, "relay-trust.json"), JSON.stringify(relayTrust), { mode: 0o600 });

    const pins = new Set([
      ...validators.map((validator) => validator.tls.fingerprint),
      relayTls.fingerprint,
    ]);
    const clientIdentity = { key: validators[0].tls.key, cert: validators[0].tls.cert };
    const nodes = [];

    for (let index = 0; index < validators.length; index += 1) {
      const args = [
        CLI, "--mode", "validator", "--host", "127.0.0.1",
        "--port", String(validatorPorts[index]),
        "--data", join(dir, `validator-data-${index + 1}`),
        "--genesis", join(netDir, "genesis.json"),
        "--validator-key", join(netDir, `validator-${index + 1}.json`),
        "--identity", join(netDir, `validator-node-${index + 1}.json`),
        "--trust", join(netDir, `validator-trust-${index + 1}.json`),
        "--round-ms", String(ROUND_MS),
        "--peer", relayUrl,
        ...validatorUrls.filter((_, peerIndex) => peerIndex !== index).flatMap((url) => ["--peer", url]),
      ];
      const processHandle = startProcess(args, {
        SNN_VALIDATOR_PASSPHRASE: PASS,
        SNN_IDENTITY_PASSPHRASE: PASS,
      });
      children.push(processHandle);
      nodes.push({ url: validatorUrls[index], processHandle });
    }
    await Promise.all(nodes.map((node) => node.processHandle.ready));

    const relayArgs = [
      CLI, "--mode", "relay", "--host", "127.0.0.1",
      "--port", String(relayPort),
      "--data", join(dir, "relay-data"),
      "--genesis", join(netDir, "genesis.json"),
      "--identity", join(netDir, "relay-identity.json"),
      "--trust", join(netDir, "relay-trust.json"),
      ...validatorUrls.flatMap((url) => ["--peer", url]),
    ];
    const startRelay = () => startProcess(relayArgs, { SNN_IDENTITY_PASSPHRASE: PASS });
    relayProcess = startRelay();
    await relayProcess.ready;

    const getStatus = async (url) => {
      const response = await peerRequest({
        url, path: "/status", pins, identity: clientIdentity, timeoutMs: 3_000,
      });
      return response.body;
    };
    const expectedMesh = [relayUrl, ...validatorUrls].sort();
    const getPeers = async (url) => {
      const response = await peerRequest({
        url, path: "/peers", pins, identity: clientIdentity, timeoutMs: 3_000,
      });
      return Array.isArray(response.body?.peers)
        ? [...new Set(response.body.peers)].sort()
        : null;
    };
    const waitForActiveMesh = async () => {
      let lastLists = null;
      try {
        await waitFor(async () => {
          const peerLists = await Promise.all([
            ...validatorUrls.map((url) => getPeers(url)),
            getPeers(relayUrl),
          ]);
          lastLists = peerLists;
          return peerLists.every((peers) => peers !== null &&
            peers.length === expectedMesh.length &&
            expectedMesh.every((url, index) => url === peers[index]));
        }, "active peer mesh across four validators and relay");
      } catch (error) {
        throw new Error(`${error.message}; expected=${JSON.stringify(expectedMesh)}; lists=${JSON.stringify(lastLists)}`);
      }
    };
    const waitValidatorsAt = async (target) => {
      let lastStatuses = null;
      try {
        return await waitFor(async () => {
          const statuses = await Promise.all(nodes.map((node) => getStatus(node.url)));
          lastStatuses = statuses;
          const sameTip = statuses.every((status) =>
            status.height === statuses[0].height && status.tipHash === statuses[0].tipHash,
          );
          return statuses.every((status) => status.height >= target) && sameTip ? statuses : null;
        }, `all four validators to agree at or above height ${target}`);
      } catch (error) {
        const logs = nodes.map((node) => node.processHandle.output());
        const relayLogs = relayProcess?.output() ?? null;
        throw new Error(`${error.message}; statuses=${JSON.stringify(lastStatuses)}; logs=${JSON.stringify(logs)}; relayLogs=${JSON.stringify(relayLogs)}`);
      }
    };

    const submit = async (nonce) => {
      const tx = await signedTransfer(alice, bob.address, "1", nonce);
      await Promise.all(nodes.map((node) => peerRequest({
        url: node.url, method: "POST", path: "/tx", body: tx,
        pins, identity: clientIdentity, timeoutMs: 5_000,
      })));
    };

    await waitFor(async () => {
      const status = await getStatus(relayUrl);
      return status.validator === false ? status : null;
    }, "relay to report validator=false");

    await waitForActiveMesh();
    await submit(0);
    await waitValidatorsAt(1);
    await waitFor(async () => (await getStatus(relayUrl)).height >= 1, "relay to receive the first certified block");

    await stopProcess(relayProcess);
    relayProcess = null;

    await submit(1);
    const committed = await waitValidatorsAt(2);
    const committedHeight = committed[0].height;
    const committedHashes = await Promise.all(nodes.map(async (node) => {
      const response = await peerRequest({
        url: node.url, path: `/blocks?from=${committedHeight}&limit=1`,
        pins, identity: clientIdentity, timeoutMs: 3_000,
      });
      return response.body[0]?.hash;
    }));
    assert.equal(new Set(committedHashes).size, 1, "the four validators must agree on the same committed tip while the relay is offline");
    assert.ok(committed.every((status) => status.validator === true));

    relayProcess = startRelay();
    const relayReady = await relayProcess.ready;
    assert.ok(relayReady.height >= 1, "relay restarts from its persisted chain before attempting recovery");
    const recovered = await waitFor(async () => {
      const status = await getStatus(relayUrl);
      return status.height >= committedHeight ? status : null;
    }, "restarted relay to catch up to the validators' committed tip");
    assert.equal(recovered.validator, false, "relay remains a non-validator after recovery");
    const relayBlock = await peerRequest({
      url: relayUrl, path: `/blocks?from=${committedHeight}&limit=1`,
      pins, identity: clientIdentity, timeoutMs: 3_000,
    });
    assert.equal(relayBlock.body[0]?.hash, committedHashes[0], "relay must recover the exact validator-committed tip block, even if validators advance again during recovery");
  } finally {
    if (relayProcess) await stopProcess(relayProcess).catch(() => relayProcess.child.kill("SIGKILL"));
    await Promise.all(children.map((child) => stopProcess(child).catch(() => child.child.kill("SIGKILL"))));
    rmSync(dir, { recursive: true, force: true });
  }
});
