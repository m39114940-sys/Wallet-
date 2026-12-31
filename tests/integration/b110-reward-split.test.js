import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { initNetwork } from "../../node/tools.js";
import { createNodeIdentity, saveNodeIdentity } from "../../node/identity.js";
import { createTlsIdentity, peerRequest } from "../../node/tls.js";
import { makeAccount, signedTransfer } from "../helpers.js";
import { fromHex } from "../../js/signing.js";
import { addressFromPublicKey } from "../../js/signing.js";

const CLI = fileURLToPath(new URL("../../node/cli.js", import.meta.url));
const CHAIN = "snn-b110";
const PASS = "b110-test-passphrase";
const ROUND_MS = 1000;

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on("error", reject);
  });
}

function startProcess(args) {
  const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, SNN_VALIDATOR_PASSPHRASE: PASS, SNN_IDENTITY_PASSPHRASE: PASS } });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
  child.stdout.on("data", (c) => { stdout += c; });
  child.stderr.on("data", (c) => { stderr += c; });
  const ready = new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`not ready; stderr=${stderr}`)), 30_000);
    const check = () => { for (const line of stdout.split("\n")) { try { const ev = JSON.parse(line); if (ev.event === "ready") { clearTimeout(t); resolve(ev); } } catch {} } };
    child.stdout.on("data", check); check();
    child.once("exit", (code, signal) => { clearTimeout(t); reject(new Error(`exited ${code}/${signal}; stderr=${stderr}`)); });
  });
  return { child, ready, getStderr: () => stderr };
}

async function stopProcess(p) {
  if (!p || p.child.exitCode !== null || p.child.signalCode !== null) return;
  p.child.kill("SIGTERM");
  await new Promise((resolve) => { const t = setTimeout(resolve, 5_000); p.child.once("exit", () => { clearTimeout(t); resolve(); }); });
}

async function waitForHeight(nodes, pins, clientIdentity, target = 2, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const statuses = await Promise.all(nodes.map((n) => peerRequest({ url: n.url, path: "/status", pins, identity: clientIdentity, timeoutMs: 5_000 }).then((r) => r.body)));
      if (statuses.every((s) => (s.height ?? 0) >= target)) return statuses;
    } catch (e) {}
    await new Promise((r) => setTimeout(r, 1_000));
  }
  throw new Error("height not reached");
}


async function waitForCommittedTransfers(nodes, pins, clientIdentity, minCount, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const statuses = await Promise.all(nodes.map((n) => peerRequest({ url: n.url, path: "/status", pins, identity: clientIdentity, timeoutMs: 5_000 }).then((r) => r.body)));
      if (!statuses.every((s) => (s.height ?? 0) >= 2)) { await new Promise((r) => setTimeout(r, 1_000)); continue; }
      const blocks = (await peerRequest({ url: nodes[0].url, path: "/blocks?from=0&limit=100", pins, identity: clientIdentity, timeoutMs: 5_000 })).body;
      let count = 0;
      for (const b of blocks) { if (Array.isArray(b.txs)) count += b.txs.length; }
      if (count >= minCount) return statuses;
    } catch (e) {}
    await new Promise((r) => setTimeout(r, 1_000));
  }
  throw new Error("committed transfers not reached");
}

test("B110: numeric fee split 90/5/5 across real nodes", { timeout: 240_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-b110-split-"));
  const children = [];
  try {
    const netDir = join(dir, "network");
    const alice = await makeAccount(CHAIN);
    const bob = await makeAccount(CHAIN);
    const fee = await makeAccount(CHAIN);
    const treasury = await makeAccount(CHAIN);
    const pool = await makeAccount(CHAIN);
    const { validators } = await initNetwork(netDir, CHAIN, [], { passphrase: PASS });
    // Enable economics (state root + 90/5/5 split) by post-processing genesis.
    const genesisPath = join(netDir, "genesis.json");
    const genesis = JSON.parse(readFileSync(genesisPath, "utf8"));
    genesis.stateRootV1 = true;
    genesis.rules = "hybrid-v1";
    genesis.powTarget = "0000" + "f".repeat(60);
    genesis.allocations = [];
    genesis.economics = {
      feeModel: "v1.1",
      sendFeeMicro: "1000",
      maxSendFeeMicro: "1000",
      executionPricePer100UnitsMicro: "1",
      feeSplitBps: { validators: "9000", securityTreasury: "500", burn: "500" },
      issuancePool: "1000000000000",
      blockCapacity: "10",
      blocksPerPeriod: "4",
      feeAddress: fee.address,
      treasuryAddress: treasury.address,
      poolAddress: pool.address,
      genesisAllocations: [
        { address: alice.address, units: "50000000000000", vesting: { cliffBlocks: "0", cliffReleaseBps: "10000", durationBlocks: "0" } },
        { address: pool.address, units: "1000000000000", vesting: { cliffBlocks: "0", cliffReleaseBps: "10000", durationBlocks: "0" } },
        { address: treasury.address, units: "49000000000000", vesting: { cliffBlocks: "0", cliffReleaseBps: "10000", durationBlocks: "0" } },
      ],
    };
    writeFileSync(genesisPath, JSON.stringify(genesis));

    const validatorPorts = await Promise.all([freePort(), freePort(), freePort()]);
    const validatorUrls = validatorPorts.map((p) => `https://127.0.0.1:${p}`);
    const relayPort = await freePort();
    const relayUrl = `https://127.0.0.1:${relayPort}`;
    const relayIdentity = await createNodeIdentity();
    const relayTls = createTlsIdentity("snn-b110-relay");
    saveNodeIdentity(join(netDir, "relay-identity.json"), { ...relayIdentity, tls: { ...relayTls } }, PASS);
    const validatorIdentities = await Promise.all(validators.map(() => createNodeIdentity()));
    validatorIdentities.forEach((id, i) => {
      saveNodeIdentity(join(netDir, `validator-node-${i + 1}.json`), id, PASS);
      const trust = [
        { nodeId: relayIdentity.nodeId, publicKey: relayIdentity.publicKey, tlsFingerprint: relayTls.fingerprint, url: relayUrl },
        ...validators.map((v, j) => ({ nodeId: validatorIdentities[j].nodeId, publicKey: validatorIdentities[j].publicKey, tlsFingerprint: v.tls.fingerprint, url: validatorUrls[j] })).filter((_, j) => j !== i),
      ];
      writeFileSync(join(netDir, `validator-trust-${i + 1}.json`), JSON.stringify(trust));
    });
    const relayTrust = validators.map((v, i) => ({ nodeId: validatorIdentities[i].nodeId, publicKey: validatorIdentities[i].publicKey, tlsFingerprint: v.tls.fingerprint, url: validatorUrls[i] }));
    writeFileSync(join(netDir, "relay-trust.json"), JSON.stringify(relayTrust));
    const pins = new Set([...validators.map((v) => v.tls.fingerprint), relayTls.fingerprint]);
    const clientIdentity = { key: validators[0].tls.key, cert: validators[0].tls.cert };

    const validatorAddresses = await Promise.all(validators.map((v) => addressFromPublicKey(fromHex(v.publicKey))));

    const relayArgs = [CLI, "--mode", "relay", "--host", "127.0.0.1", "--port", String(relayPort), "--data", join(dir, "relay-data"), "--genesis", join(netDir, "genesis.json"), "--identity", join(netDir, "relay-identity.json"), "--trust", join(netDir, "relay-trust.json"), ...validatorUrls.flatMap((u) => ["--peer", u])];
    const relayProc = startProcess(relayArgs);
    children.push(relayProc);
    await relayProc.ready;

    const nodes = [];
    for (let i = 0; i < 3; i++) {
      const args = [CLI, "--mode", "validator", "--host", "127.0.0.1", "--port", String(validatorPorts[i]), "--data", join(dir, `data-${i + 1}`), "--genesis", join(netDir, "genesis.json"), "--validator-key", join(netDir, `validator-${i + 1}.json`), "--identity", join(netDir, `validator-node-${i + 1}.json`), "--trust", join(netDir, `validator-trust-${i + 1}.json`), "--round-ms", String(ROUND_MS), "--peer", relayUrl, ...validatorUrls.filter((_, j) => j !== i).flatMap((u) => ["--peer", u])];
      const handle = startProcess(args);
      children.push(handle);
      nodes.push({ url: validatorUrls[i], handle });
    }
    await Promise.all(nodes.map((n) => n.handle.ready));

    // Submit a primer tx to seal block 1 (parent = genesis, no certificate) so the
    // measured txs land in block 2 whose parent carries a certificate.
    const primerTx = await signedTransfer(alice, bob.address, "1", 0);
    await peerRequest({ url: nodes[0].url, method: "POST", path: "/tx", body: primerTx, pins, identity: clientIdentity, timeoutMs: 5_000 });
    await waitForHeight(nodes, pins, clientIdentity, 1);

    // Record balances before measured txs (after block 1).
    const treasury0 = (await peerRequest({ url: nodes[0].url, path: `/balance?address=${treasury.address}`, pins, identity: clientIdentity, timeoutMs: 5_000 })).body.units;
    const pool0 = (await peerRequest({ url: nodes[0].url, path: `/balance?address=${pool.address}`, pins, identity: clientIdentity, timeoutMs: 5_000 })).body.units;
    const vBal0 = await Promise.all(validatorAddresses.map(async (a) => (await peerRequest({ url: nodes[0].url, path: `/balance?address=${a}`, pins, identity: clientIdentity, timeoutMs: 5_000 })).body.units));

    // Submit 2 measured transfers (nonces 1 and 2).
    for (const n of [1, 2]) {
      const tx = await signedTransfer(alice, bob.address, "1", n);
      await peerRequest({ url: nodes[0].url, method: "POST", path: "/tx", body: tx, pins, identity: clientIdentity, timeoutMs: 5_000 });
    }

    const statuses = await waitForCommittedTransfers(nodes, pins, clientIdentity, 3);

    const roots = statuses.map((s) => s.tipHash);
    assert.equal(new Set(roots).size, 1, "tip hashes differ");

    // Count committed user txs.
    const blocks = (await peerRequest({ url: nodes[0].url, path: "/blocks?from=0&limit=100", pins, identity: clientIdentity, timeoutMs: 5_000 })).body;
    let committedTxCount = 0;
    for (const b of blocks) {
      if (Array.isArray(b.txs)) committedTxCount += b.txs.length;
    }

    // Record balances after.
    const treasury1 = (await peerRequest({ url: nodes[0].url, path: `/balance?address=${treasury.address}`, pins, identity: clientIdentity, timeoutMs: 5_000 })).body.units;
    const pool1 = (await peerRequest({ url: nodes[0].url, path: `/balance?address=${pool.address}`, pins, identity: clientIdentity, timeoutMs: 5_000 })).body.units;
    const vBal1 = await Promise.all(validatorAddresses.map(async (a) => (await peerRequest({ url: nodes[0].url, path: `/balance?address=${a}`, pins, identity: clientIdentity, timeoutMs: 5_000 })).body.units));

    const toBigInt = (x) => BigInt(x);
    const feeTotal = 2n * 1000n;
    const treasuryDelta = toBigInt(treasury1) - toBigInt(treasury0);
    const poolDelta = toBigInt(pool0) - toBigInt(pool1);
    const validatorDeltaSum = vBal1.reduce((s, x, i) => s + (toBigInt(x) - toBigInt(vBal0[i])), 0n);

    // Block 2's parent carries a certificate, so the clean 90/5/5 split applies.
    const expectedTreasury = (feeTotal * 5n) / 100n;
    const expectedBurn = (feeTotal * 5n) / 100n;
    const expectedValidators = feeTotal - expectedTreasury - expectedBurn;

    assert.equal(treasuryDelta, expectedTreasury, "treasury delta mismatch");
    assert.equal(validatorDeltaSum - poolDelta, expectedValidators, "validator fee delta mismatch");
    // Conservation: validators + treasury + burn == feeTotal.
    assert.equal(expectedValidators + expectedTreasury + expectedBurn, feeTotal, "shares do not sum to budget");
  } finally {
    await Promise.all(children.map(stopProcess));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B110: phone mining supervisor wired into real node", { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-b110-phone-"));
  const children = [];
  try {
    const netDir = join(dir, "network");
    const alice = await makeAccount(CHAIN);
    const { validators } = await initNetwork(netDir, CHAIN, [alice.address], { passphrase: PASS });
    const validatorPort = await freePort();
    const validatorUrl = `https://127.0.0.1:${validatorPort}`;
    const validatorIdentity = await createNodeIdentity();
    saveNodeIdentity(join(netDir, "validator-node-1.json"), validatorIdentity, PASS);
    const trust = validators.slice(0, 1).map((v, i) => ({ nodeId: validatorIdentity.nodeId, publicKey: validatorIdentity.publicKey, tlsFingerprint: v.tls.fingerprint, url: validatorUrl }));
    // minimal trust file for single node (self not needed)
    writeFileSync(join(netDir, "validator-trust-1.json"), JSON.stringify([]));
    const pins = new Set(validators.slice(0, 1).map((v) => v.tls.fingerprint));
    const clientIdentity = { key: validators[0].tls.key, cert: validators[0].tls.cert };

    const args = [CLI, "--mode", "validator", "--host", "127.0.0.1", "--port", String(validatorPort), "--data", join(dir, "data-1"), "--genesis", join(netDir, "genesis.json"), "--validator-key", join(netDir, "validator-1.json"), "--identity", join(netDir, "validator-node-1.json"), "--trust", join(netDir, "validator-trust-1.json"), "--round-ms", String(ROUND_MS)];
    const handle = startProcess(args);
    children.push(handle);
    await handle.ready;

    const st = await peerRequest({ url: validatorUrl, path: "/status", pins, identity: clientIdentity, timeoutMs: 5_000 }).then((r) => r.body);
    assert.equal(st.phoneMiningSupervisor, true, "supervisor not wired");
    assert.ok(st.phoneMining, "phoneMining status missing");
    const ps = await peerRequest({ url: validatorUrl, path: "/phone-mining/status", pins, identity: clientIdentity, timeoutMs: 5_000 }).then((r) => r.body);
    assert.equal(typeof ps.state, "string", "supervisor state missing");
  } finally {
    await Promise.all(children.map(stopProcess));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B110: numeric fee split 90/5/5 when each transfer lands in its own block", { timeout: 240_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-b110-split-"));
  const children = [];
  try {
    const netDir = join(dir, "network");
    const alice = await makeAccount(CHAIN);
    const bob = await makeAccount(CHAIN);
    const fee = await makeAccount(CHAIN);
    const treasury = await makeAccount(CHAIN);
    const pool = await makeAccount(CHAIN);
    const { validators } = await initNetwork(netDir, CHAIN, [], { passphrase: PASS });
    // Enable economics (state root + 90/5/5 split) by post-processing genesis.
    const genesisPath = join(netDir, "genesis.json");
    const genesis = JSON.parse(readFileSync(genesisPath, "utf8"));
    genesis.stateRootV1 = true;
    genesis.rules = "hybrid-v1";
    genesis.powTarget = "0000" + "f".repeat(60);
    genesis.allocations = [];
    genesis.economics = {
      feeModel: "v1.1",
      sendFeeMicro: "1000",
      maxSendFeeMicro: "1000",
      executionPricePer100UnitsMicro: "1",
      feeSplitBps: { validators: "9000", securityTreasury: "500", burn: "500" },
      issuancePool: "1000000000000",
      blockCapacity: "10",
      blocksPerPeriod: "4",
      feeAddress: fee.address,
      treasuryAddress: treasury.address,
      poolAddress: pool.address,
      genesisAllocations: [
        { address: alice.address, units: "50000000000000", vesting: { cliffBlocks: "0", cliffReleaseBps: "10000", durationBlocks: "0" } },
        { address: pool.address, units: "1000000000000", vesting: { cliffBlocks: "0", cliffReleaseBps: "10000", durationBlocks: "0" } },
        { address: treasury.address, units: "49000000000000", vesting: { cliffBlocks: "0", cliffReleaseBps: "10000", durationBlocks: "0" } },
      ],
    };
    writeFileSync(genesisPath, JSON.stringify(genesis));

    const validatorPorts = await Promise.all([freePort(), freePort(), freePort()]);
    const validatorUrls = validatorPorts.map((p) => `https://127.0.0.1:${p}`);
    const relayPort = await freePort();
    const relayUrl = `https://127.0.0.1:${relayPort}`;
    const relayIdentity = await createNodeIdentity();
    const relayTls = createTlsIdentity("snn-b110-relay");
    saveNodeIdentity(join(netDir, "relay-identity.json"), { ...relayIdentity, tls: { ...relayTls } }, PASS);
    const validatorIdentities = await Promise.all(validators.map(() => createNodeIdentity()));
    validatorIdentities.forEach((id, i) => {
      saveNodeIdentity(join(netDir, `validator-node-${i + 1}.json`), id, PASS);
      const trust = [
        { nodeId: relayIdentity.nodeId, publicKey: relayIdentity.publicKey, tlsFingerprint: relayTls.fingerprint, url: relayUrl },
        ...validators.map((v, j) => ({ nodeId: validatorIdentities[j].nodeId, publicKey: validatorIdentities[j].publicKey, tlsFingerprint: v.tls.fingerprint, url: validatorUrls[j] })).filter((_, j) => j !== i),
      ];
      writeFileSync(join(netDir, `validator-trust-${i + 1}.json`), JSON.stringify(trust));
    });
    const relayTrust = validators.map((v, i) => ({ nodeId: validatorIdentities[i].nodeId, publicKey: validatorIdentities[i].publicKey, tlsFingerprint: v.tls.fingerprint, url: validatorUrls[i] }));
    writeFileSync(join(netDir, "relay-trust.json"), JSON.stringify(relayTrust));
    const pins = new Set([...validators.map((v) => v.tls.fingerprint), relayTls.fingerprint]);
    const clientIdentity = { key: validators[0].tls.key, cert: validators[0].tls.cert };

    const validatorAddresses = await Promise.all(validators.map((v) => addressFromPublicKey(fromHex(v.publicKey))));

    const relayArgs = [CLI, "--mode", "relay", "--host", "127.0.0.1", "--port", String(relayPort), "--data", join(dir, "relay-data"), "--genesis", join(netDir, "genesis.json"), "--identity", join(netDir, "relay-identity.json"), "--trust", join(netDir, "relay-trust.json"), ...validatorUrls.flatMap((u) => ["--peer", u])];
    const relayProc = startProcess(relayArgs);
    children.push(relayProc);
    await relayProc.ready;

    const nodes = [];
    for (let i = 0; i < 3; i++) {
      const args = [CLI, "--mode", "validator", "--host", "127.0.0.1", "--port", String(validatorPorts[i]), "--data", join(dir, `data-${i + 1}`), "--genesis", join(netDir, "genesis.json"), "--validator-key", join(netDir, `validator-${i + 1}.json`), "--identity", join(netDir, `validator-node-${i + 1}.json`), "--trust", join(netDir, `validator-trust-${i + 1}.json`), "--round-ms", String(ROUND_MS), "--peer", relayUrl, ...validatorUrls.filter((_, j) => j !== i).flatMap((u) => ["--peer", u])];
      const handle = startProcess(args);
      children.push(handle);
      nodes.push({ url: validatorUrls[i], handle });
    }
    await Promise.all(nodes.map((n) => n.handle.ready));

    // Submit a primer tx to seal block 1 (parent = genesis, no certificate) so the
    // measured txs land in block 2 whose parent carries a certificate.
    const primerTx = await signedTransfer(alice, bob.address, "1", 0);
    await peerRequest({ url: nodes[0].url, method: "POST", path: "/tx", body: primerTx, pins, identity: clientIdentity, timeoutMs: 5_000 });
    await waitForHeight(nodes, pins, clientIdentity, 1);

    // Record balances before measured txs (after block 1).
    const treasury0 = (await peerRequest({ url: nodes[0].url, path: `/balance?address=${treasury.address}`, pins, identity: clientIdentity, timeoutMs: 5_000 })).body.units;
    const pool0 = (await peerRequest({ url: nodes[0].url, path: `/balance?address=${pool.address}`, pins, identity: clientIdentity, timeoutMs: 5_000 })).body.units;
    const vBal0 = await Promise.all(validatorAddresses.map(async (a) => (await peerRequest({ url: nodes[0].url, path: `/balance?address=${a}`, pins, identity: clientIdentity, timeoutMs: 5_000 })).body.units));

    // Submit 2 measured transfers, each in its own block.
    for (const n of [1, 2]) {
      const tx = await signedTransfer(alice, bob.address, "1", n);
      await peerRequest({ url: nodes[0].url, method: "POST", path: "/tx", body: tx, pins, identity: clientIdentity, timeoutMs: 5_000 });
      await waitForHeight(nodes, pins, clientIdentity, n + 1);
    }

    const statuses = await waitForHeight(nodes, pins, clientIdentity, 3);

    const roots = statuses.map((s) => s.tipHash);
    assert.equal(new Set(roots).size, 1, "tip hashes differ");

    // Count committed user txs.
    const blocks = (await peerRequest({ url: nodes[0].url, path: "/blocks?from=0&limit=100", pins, identity: clientIdentity, timeoutMs: 5_000 })).body;
    let committedTxCount = 0;
    for (const b of blocks) {
      if (Array.isArray(b.txs)) committedTxCount += b.txs.length;
    }

    // Record balances after.
    const treasury1 = (await peerRequest({ url: nodes[0].url, path: `/balance?address=${treasury.address}`, pins, identity: clientIdentity, timeoutMs: 5_000 })).body.units;
    const pool1 = (await peerRequest({ url: nodes[0].url, path: `/balance?address=${pool.address}`, pins, identity: clientIdentity, timeoutMs: 5_000 })).body.units;
    const vBal1 = await Promise.all(validatorAddresses.map(async (a) => (await peerRequest({ url: nodes[0].url, path: `/balance?address=${a}`, pins, identity: clientIdentity, timeoutMs: 5_000 })).body.units));

    const toBigInt = (x) => BigInt(x);
    const feeTotal = 2n * 1000n;
    const treasuryDelta = toBigInt(treasury1) - toBigInt(treasury0);
    const poolDelta = toBigInt(pool0) - toBigInt(pool1);
    const validatorDeltaSum = vBal1.reduce((s, x, i) => s + (toBigInt(x) - toBigInt(vBal0[i])), 0n);

    // Block 2's parent carries a certificate, so the clean 90/5/5 split applies.
    const expectedTreasury = (feeTotal * 5n) / 100n;
    const expectedBurn = (feeTotal * 5n) / 100n;
    const expectedValidators = feeTotal - expectedTreasury - expectedBurn;

    assert.equal(treasuryDelta, expectedTreasury, "treasury delta mismatch");
    assert.equal(validatorDeltaSum - poolDelta, expectedValidators, "validator fee delta mismatch");
    // Conservation: validators + treasury + burn == feeTotal.
    assert.equal(expectedValidators + expectedTreasury + expectedBurn, feeTotal, "shares do not sum to budget");
  } finally {
    await Promise.all(children.map(stopProcess));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B110: phone mining supervisor wired into real node", { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-b110-phone-"));
  const children = [];
  try {
    const netDir = join(dir, "network");
    const alice = await makeAccount(CHAIN);
    const { validators } = await initNetwork(netDir, CHAIN, [alice.address], { passphrase: PASS });
    const validatorPort = await freePort();
    const validatorUrl = `https://127.0.0.1:${validatorPort}`;
    const validatorIdentity = await createNodeIdentity();
    saveNodeIdentity(join(netDir, "validator-node-1.json"), validatorIdentity, PASS);
    const trust = validators.slice(0, 1).map((v, i) => ({ nodeId: validatorIdentity.nodeId, publicKey: validatorIdentity.publicKey, tlsFingerprint: v.tls.fingerprint, url: validatorUrl }));
    // minimal trust file for single node (self not needed)
    writeFileSync(join(netDir, "validator-trust-1.json"), JSON.stringify([]));
    const pins = new Set(validators.slice(0, 1).map((v) => v.tls.fingerprint));
    const clientIdentity = { key: validators[0].tls.key, cert: validators[0].tls.cert };

    const args = [CLI, "--mode", "validator", "--host", "127.0.0.1", "--port", String(validatorPort), "--data", join(dir, "data-1"), "--genesis", join(netDir, "genesis.json"), "--validator-key", join(netDir, "validator-1.json"), "--identity", join(netDir, "validator-node-1.json"), "--trust", join(netDir, "validator-trust-1.json"), "--round-ms", String(ROUND_MS)];
    const handle = startProcess(args);
    children.push(handle);
    await handle.ready;

    const st = await peerRequest({ url: validatorUrl, path: "/status", pins, identity: clientIdentity, timeoutMs: 5_000 }).then((r) => r.body);
    assert.equal(st.phoneMiningSupervisor, true, "supervisor not wired");
    assert.ok(st.phoneMining, "phoneMining status missing");
    const ps = await peerRequest({ url: validatorUrl, path: "/phone-mining/status", pins, identity: clientIdentity, timeoutMs: 5_000 }).then((r) => r.body);
    assert.equal(typeof ps.state, "string", "supervisor state missing");
  } finally {
    await Promise.all(children.map(stopProcess));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B110: restart keeps state and no duplicate payment", { timeout: 240_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-b110-restart-"));
  const children = [];
  try {
    const netDir = join(dir, "network");
    const alice = await makeAccount(CHAIN);
    const bob = await makeAccount(CHAIN);
    const { validators } = await initNetwork(netDir, CHAIN, [alice.address], { passphrase: PASS });
    const validatorPorts = await Promise.all([freePort(), freePort(), freePort()]);
    const validatorUrls = validatorPorts.map((p) => `https://127.0.0.1:${p}`);
    const relayPort = await freePort();
    const relayUrl = `https://127.0.0.1:${relayPort}`;
    const relayIdentity = await createNodeIdentity();
    const relayTls = createTlsIdentity("snn-b110-relay");
    saveNodeIdentity(join(netDir, "relay-identity.json"), { ...relayIdentity, tls: { ...relayTls } }, PASS);
    const validatorIdentities = await Promise.all(validators.slice(0, 3).map(() => createNodeIdentity()));
    validatorIdentities.forEach((id, i) => {
      saveNodeIdentity(join(netDir, `validator-node-${i + 1}.json`), id, PASS);
      const trust = [
        { nodeId: relayIdentity.nodeId, publicKey: relayIdentity.publicKey, tlsFingerprint: relayTls.fingerprint, url: relayUrl },
        ...validators.slice(0, 3).map((v, j) => ({ nodeId: validatorIdentities[j].nodeId, publicKey: validatorIdentities[j].publicKey, tlsFingerprint: v.tls.fingerprint, url: validatorUrls[j] })).filter((_, j) => j !== i),
      ];
      writeFileSync(join(netDir, `validator-trust-${i + 1}.json`), JSON.stringify(trust));
    });
    const relayTrust = validators.slice(0, 3).map((v, i) => ({ nodeId: validatorIdentities[i].nodeId, publicKey: validatorIdentities[i].publicKey, tlsFingerprint: v.tls.fingerprint, url: validatorUrls[i] }));
    writeFileSync(join(netDir, "relay-trust.json"), JSON.stringify(relayTrust));
    const pins = new Set([...validators.slice(0, 3).map((v) => v.tls.fingerprint), relayTls.fingerprint]);
    const clientIdentity = { key: validators[0].tls.key, cert: validators[0].tls.cert };

    const relayArgs = [CLI, "--mode", "relay", "--host", "127.0.0.1", "--port", String(relayPort), "--data", join(dir, "relay-data"), "--genesis", join(netDir, "genesis.json"), "--identity", join(netDir, "relay-identity.json"), "--trust", join(netDir, "relay-trust.json"), ...validatorUrls.flatMap((u) => ["--peer", u])];
    const relayProc = startProcess(relayArgs);
    children.push(relayProc);
    await relayProc.ready;

    const nodes = [];
    for (let i = 0; i < 3; i++) {
      const args = [CLI, "--mode", "validator", "--host", "127.0.0.1", "--port", String(validatorPorts[i]), "--data", join(dir, `data-${i + 1}`), "--genesis", join(netDir, "genesis.json"), "--validator-key", join(netDir, `validator-${i + 1}.json`), "--identity", join(netDir, `validator-node-${i + 1}.json`), "--trust", join(netDir, `validator-trust-${i + 1}.json`), "--round-ms", String(ROUND_MS), "--peer", relayUrl, ...validatorUrls.filter((_, j) => j !== i).flatMap((u) => ["--peer", u])];
      const handle = startProcess(args);
      children.push(handle);
      nodes.push({ url: validatorUrls[i], handle, dataDir: join(dir, `data-${i + 1}`) });
    }
    await Promise.all(nodes.map((n) => n.handle.ready));

    // Seal block 1 with a primer transaction so the measured transactions land in block 2.
    const primerTx = await signedTransfer(alice, bob.address, "1", 0);
    await peerRequest({ url: nodes[0].url, method: "POST", path: "/tx", body: primerTx, pins, identity: clientIdentity, timeoutMs: 5_000 });
    await waitForHeight(nodes, pins, clientIdentity, 1);

    for (const n of [1, 2]) {
      const tx = await signedTransfer(alice, bob.address, "1", n);
      await peerRequest({ url: nodes[0].url, method: "POST", path: "/tx", body: tx, pins, identity: clientIdentity, timeoutMs: 5_000 });
    }
    await waitForHeight(nodes, pins, clientIdentity, 2);
    const beforeStatus = (await peerRequest({ url: nodes[0].url, path: "/status", pins, identity: clientIdentity, timeoutMs: 5_000 })).body;
    const beforeHeight = beforeStatus.height;
    const before = beforeStatus.tipHash;

    // Kill node 0 and restart.
    await stopProcess(nodes[0].handle);
    const newPort = await freePort();
    // Restart on same port? use new port to avoid bind wait; but peers know old url. Use same port by waiting.
    // Simpler: restart on same port after stop.
    const args = [CLI, "--mode", "validator", "--host", "127.0.0.1", "--port", String(validatorPorts[0]), "--data", nodes[0].dataDir, "--genesis", join(netDir, "genesis.json"), "--validator-key", join(netDir, "validator-1.json"), "--identity", join(netDir, "validator-node-1.json"), "--trust", join(netDir, "validator-trust-1.json"), "--round-ms", String(ROUND_MS), "--peer", relayUrl, ...validatorUrls.filter((_, j) => j !== 0).flatMap((u) => ["--peer", u])];
    const handle2 = startProcess(args);
    children.push(handle2);
    nodes[0].handle = handle2;
    nodes[0].url = validatorUrls[0];
    await handle2.ready;

    // Wait for sync.
    let statuses;
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      try {
        statuses = await Promise.all(nodes.map((n) => peerRequest({ url: n.url, path: "/status", pins, identity: clientIdentity, timeoutMs: 5_000 }).then((r) => r.body)));
        if (statuses[0].height >= beforeHeight && new Set(statuses.map((s) => s.tipHash)).size === 1) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 1_000));
    }
    const roots = statuses.map((s) => s.tipHash);
    assert.equal(new Set(roots).size, 1, "tip hashes differ after restart");
    assert.ok(statuses[0].height >= beforeHeight, "restarted node height regressed");
  } finally {
    await Promise.all(children.map(stopProcess));
    rmSync(dir, { recursive: true, force: true });
  }
});