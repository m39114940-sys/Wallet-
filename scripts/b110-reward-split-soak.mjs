#!/usr/bin/env node
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { initNetwork } from "../node/tools.js";
import { createNodeIdentity, saveNodeIdentity } from "../node/identity.js";
import { createTlsIdentity, peerRequest } from "../node/tls.js";
import { makeAccount, signedTransfer } from "../tests/helpers.js";
import { fromHex } from "../js/signing.js";
import { addressFromPublicKey } from "../js/signing.js";

const CLI = fileURLToPath(new URL("../node/cli.js", import.meta.url));
const CHAIN = "snn-b110soak";
const PASS = "b110-soak-passphrase";
const dir = mkdtempSync(join(tmpdir(), "snn-b110soak-"));
function freePort() { return new Promise((resolve, reject) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); }); s.on("error", reject); }); }
const children = [];
let exitCode = 0;
try {
  const netDir = join(dir, "network");
  const alice = await makeAccount(CHAIN);
  const bob = await makeAccount(CHAIN);
  const fee = await makeAccount(CHAIN);
  const treasury = await makeAccount(CHAIN);
  const pool = await makeAccount(CHAIN);
  const { validators } = await initNetwork(netDir, CHAIN, [], { passphrase: PASS });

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
  const relayTls = createTlsIdentity("snn-b110soak-relay");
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

  const start = (args) => {
    const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, SNN_VALIDATOR_PASSPHRASE: PASS, SNN_IDENTITY_PASSPHRASE: PASS } });
    children.push(child);
    let stdout = "";
    child.stdout.on("data", (d) => { stdout += d; });
    const ready = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("not ready")), 30_000);
      const check = () => { for (const line of stdout.split("\n")) { try { const ev = JSON.parse(line); if (ev.event === "ready") { clearTimeout(t); resolve(); } } catch {} } };
      child.stdout.on("data", check); check();
    });
    return { child, ready };
  };

  const relayArgs = [CLI, "--mode", "relay", "--host", "127.0.0.1", "--port", String(relayPort), "--data", join(dir, "relay-data"), "--genesis", join(netDir, "genesis.json"), "--identity", join(netDir, "relay-identity.json"), "--trust", join(netDir, "relay-trust.json"), ...validatorUrls.flatMap((u) => ["--peer", u])];
  const relayProc = start(relayArgs);
  await relayProc.ready;
  const nodes = [];
  for (let i = 0; i < 3; i++) {
    const args = [CLI, "--mode", "validator", "--host", "127.0.0.1", "--port", String(validatorPorts[i]), "--data", join(dir, `data-${i + 1}`), "--genesis", join(netDir, "genesis.json"), "--validator-key", join(netDir, `validator-${i + 1}.json`), "--identity", join(netDir, `validator-node-${i + 1}.json`), "--trust", join(netDir, `validator-trust-${i + 1}.json`), "--round-ms", "1000", "--peer", relayUrl, ...validatorUrls.filter((_, j) => j !== i).flatMap((u) => ["--peer", u])];
    const h = start(args);
    nodes.push({ url: validatorUrls[i], handle: h });
  }
  await Promise.all(nodes.map((n) => n.handle.ready));

  // Primer tx to seal block 1.
  const primerTx = await signedTransfer(alice, bob.address, "1", 0);
  await peerRequest({ url: nodes[0].url, method: "POST", path: "/tx", body: primerTx, pins, identity: clientIdentity, timeoutMs: 5_000 });

  // Wait for height 1.
  const waitHeight = async (target) => {
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      try {
        const statuses = await Promise.all(nodes.map((n) => peerRequest({ url: n.url, path: "/status", pins, identity: clientIdentity, timeoutMs: 5_000 }).then((r) => r.body)));
        if (statuses.every((s) => (s.height ?? 0) >= target)) return statuses;
      } catch {}
      await new Promise((r) => setTimeout(r, 1_000));
    }
    throw new Error("height not reached");
  };
  await waitHeight(1);

  const treasury0 = (await peerRequest({ url: nodes[0].url, path: `/balance?address=${treasury.address}`, pins, identity: clientIdentity, timeoutMs: 5_000 })).body.units;
  const pool0 = (await peerRequest({ url: nodes[0].url, path: `/balance?address=${pool.address}`, pins, identity: clientIdentity, timeoutMs: 5_000 })).body.units;
  const validatorAddresses = await Promise.all(validators.map((v) => addressFromPublicKey(fromHex(v.publicKey))));
  const vBal0 = await Promise.all(validatorAddresses.map(async (a) => (await peerRequest({ url: nodes[0].url, path: `/balance?address=${a}`, pins, identity: clientIdentity, timeoutMs: 5_000 })).body.units));

  // Submit 2 measured txs.
  for (const n of [1, 2]) {
    const tx = await signedTransfer(alice, bob.address, "1", n);
    await peerRequest({ url: nodes[0].url, method: "POST", path: "/tx", body: tx, pins, identity: clientIdentity, timeoutMs: 5_000 });
  }
  await waitHeight(2);

  const treasury1 = (await peerRequest({ url: nodes[0].url, path: `/balance?address=${treasury.address}`, pins, identity: clientIdentity, timeoutMs: 5_000 })).body.units;
  const pool1 = (await peerRequest({ url: nodes[0].url, path: `/balance?address=${pool.address}`, pins, identity: clientIdentity, timeoutMs: 5_000 })).body.units;
  const vBal1 = await Promise.all(validatorAddresses.map(async (a) => (await peerRequest({ url: nodes[0].url, path: `/balance?address=${a}`, pins, identity: clientIdentity, timeoutMs: 5_000 })).body.units));

  const toBigInt = (x) => BigInt(x);
  const feeTotal = 2n * 1000n;
  const treasuryDelta = toBigInt(treasury1) - toBigInt(treasury0);
  const poolDelta = toBigInt(pool0) - toBigInt(pool1);
  const validatorDeltaSum = vBal1.reduce((s, x, i) => s + (toBigInt(x) - toBigInt(vBal0[i])), 0n);
  const expectedTreasury = (feeTotal * 5n) / 100n;
  const expectedBurn = (feeTotal * 5n) / 100n;
  const expectedValidators = feeTotal - expectedTreasury - expectedBurn;

  const statuses = await Promise.all(nodes.map((n) => peerRequest({ url: n.url, path: "/status", pins, identity: clientIdentity, timeoutMs: 5_000 }).then((r) => r.body)));
  const roots = statuses.map((s) => s.tipHash);

  const checks = {
    nodes: 3,
    heights: statuses.map((s) => s.height),
    rootsUnique: new Set(roots).size,
    treasuryDelta: treasuryDelta.toString(),
    poolDelta: poolDelta.toString(),
    expectedTreasury: expectedTreasury.toString(),
    expectedValidators: expectedValidators.toString(),
    expectedBurn: expectedBurn.toString(),
    treasuryOk: treasuryDelta === expectedTreasury,
  };
  // Conservation check: treasury delta + burn + validators = feeTotal (validators inferred).
  checks.validatorDelta = (validatorDeltaSum - poolDelta).toString();
  checks.validatorOk = (validatorDeltaSum - poolDelta) === expectedValidators;
  checks.conservationOk = checks.treasuryOk && checks.validatorOk && (expectedValidators + expectedTreasury + expectedBurn === feeTotal);

  const evidenceDir = join(process.cwd(), "evidence");
  const fs = await import("node:fs");
  if (!fs.existsSync(evidenceDir)) fs.mkdirSync(evidenceDir, { recursive: true });
  fs.writeFileSync(join(evidenceDir, `b110-soak-${Date.now()}.json`), JSON.stringify(checks, null, 2));
  console.log(JSON.stringify(checks, null, 2));

  if (checks.rootsUnique !== 1 || !checks.treasuryOk || !checks.validatorOk || !checks.conservationOk) {
    exitCode = 1;
  }
} catch (e) {
  console.error("SOAK_ERROR", e?.stack || e?.message || String(e));
  exitCode = 1;
} finally {
  for (const c of children) try { c.kill("SIGTERM"); } catch {}
  rmSync(dir, { recursive: true, force: true });
}
process.exit(exitCode);
