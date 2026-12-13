// A Byzantine validator against three honest validator processes over the real mutual-TLS peer API.
// The test holds validator 4's genuine signing key and TLS identity and uses them to send: a vote with a
// forged signature, a vote signed by an outsider in validator 4's name, a next-height block certified only
// by itself, a conflicting block at an already committed height, a flood of invalid signatures, and two
// conflicting precommits for one height and round. Every forgery must be rejected, the double signing must
// be punished on chain, and the three honest nodes must keep one identical ledger and keep finalizing.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { initNetwork, generateValidatorKey } from "../node/tools.js";
import { buildBlock, voteMessage } from "../chain/core.js";
import { signText } from "../chain/crypto.js";
import { peerRequest } from "../node/tls.js";
import { makeAccount, signedTransfer } from "./helpers.js";

const CLI = fileURLToPath(new URL("../node/cli.js", import.meta.url));
const CHAIN = "snn-byzantine-itest";
const ROUND_MS = 400;
const KEY_PASSPHRASE = "byzantine-test-passphrase";
const procs = [];
let dir;
let alice;
let bob;
let validators;
let pins;
let urls;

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

async function waitFor(predicate, label, timeoutMs = 90_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const v = await predicate();
      if (v) return v;
    } catch {
      /* node not ready yet */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`timed out waiting for ${label}`);
}

const tlsOf = (i) => ({ key: validators[i].tls.key, cert: validators[i].tls.cert });
const honest = () => tlsOf(0);
const get = (url, path) => peerRequest({ url, path, pins, identity: honest(), timeoutMs: 5000 }).then((r) => r.body);
const post = (url, path, body, identity) => peerRequest({ url, method: "POST", path, body, pins, identity, timeoutMs: 5000 });
const status = (url) => get(url, "/status");
const nonceOf = async (url, address) => (await get(url, `/balance?address=${address}`)).nonce;

async function transfer(from, to, amount, nonce) {
  const tx = await signedTransfer(from, to, amount, nonce);
  for (const url of urls) await post(url, "/tx", tx, honest()).catch(() => {});
  for (const url of urls) await waitFor(async () => (await nonceOf(url, from.address)) === nonce + 1, `transfer nonce ${nonce} on ${url}`);
}

async function assertOneLedger() {
  const tips = await waitFor(async () => {
    const s = await Promise.all(urls.map(status));
    return s.every((x) => x.height === s[0].height && x.tipHash === s[0].tipHash) ? s : null;
  }, "honest nodes share one tip", 60_000);
  const height = tips[0].height;
  for (let h = 1; h <= height; h++) {
    const hashes = await Promise.all(urls.map((u) => get(u, `/blocks?from=${h}&limit=1`).then((b) => b[0].hash)));
    assert.equal(new Set(hashes).size, 1, `honest nodes agree on the block at height ${h}`);
  }
  return tips[0];
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "snn-byzantine-"));
  alice = await makeAccount(CHAIN);
  bob = await makeAccount(CHAIN);
  ({ validators } = await initNetwork(dir, CHAIN, [alice.address, bob.address], { passphrase: KEY_PASSPHRASE }));
  pins = new Set(validators.map((v) => v.tls.fingerprint));
  const ports = await Promise.all([freePort(), freePort(), freePort()]);
  urls = ports.map((p) => `https://127.0.0.1:${p}`);
  // Only validators 1-3 run honest software; together they hold 75% of the weight, above the 2/3 quorum.
  for (let i = 0; i < 3; i++) {
    const args = [CLI, "--port", String(ports[i]), "--data", join(dir, `v${i + 1}`), "--genesis", join(dir, "genesis.json"),
      "--validator-key", join(dir, `validator-${i + 1}.json`), "--round-ms", String(ROUND_MS)];
    for (const p of urls.filter((_, j) => j !== i)) args.push("--peer", p);
    const child = spawn(process.execPath, args, { stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, SNN_VALIDATOR_PASSPHRASE: KEY_PASSPHRASE } });
    child.stderr.on("data", (d) => process.env.SNN_TEST_DEBUG && process.stderr.write(d));
    procs.push(child);
  }
});

after(async () => {
  for (const p of procs) {
    if (p.exitCode !== null || p.signalCode !== null) continue;
    const exited = new Promise((r) => p.once("exit", r));
    p.kill("SIGTERM");
    await exited;
  }
  rmSync(dir, { recursive: true, force: true });
});

test("forged signatures and conflicting blocks from a Byzantine validator are rejected and the ledger stays unified", { timeout: 360_000 }, async () => {
  const byz = validators[3];
  for (const url of urls) await waitFor(() => status(url), `peer API on ${url}`);

  // Baseline: the honest majority finalizes a transfer.
  await transfer(alice, bob.address, "1", 0);
  const before = await assertOneLedger();
  const target = urls[0];
  const next = before.height + 1;

  // 1. A vote whose signature does not match its content.
  const realSig = await signText(byz.privateKeyDer, voteMessage(CHAIN, "precommit", next, 0, "a".repeat(64)));
  let res = await post(target, "/consensus", { kind: "vote", payload: { type: "precommit", height: next, round: 0, blockHash: "b".repeat(64), validator: byz.publicKey, signature: realSig } }, tlsOf(3));
  assert.equal(res.status, 400);
  assert.equal(res.body.code, "BAD_SIGNATURE", "a signature over different content is rejected");

  // 2. An outsider signs a vote in validator 4's name.
  const outsider = await generateValidatorKey();
  const outsiderSig = await signText(outsider.privateKeyDer, voteMessage(CHAIN, "prevote", next, 0, "c".repeat(64)));
  res = await post(target, "/consensus", { kind: "vote", payload: { type: "prevote", height: next, round: 0, blockHash: "c".repeat(64), validator: byz.publicKey, signature: outsiderSig } }, tlsOf(3));
  assert.equal(res.status, 400);
  assert.equal(res.body.code, "BAD_SIGNATURE", "a vote signed by another key is rejected");

  // 3. A next-height block certified by the Byzantine validator alone (25% of the weight).
  const forged = buildBlock({ height: next, timestamp: Date.now(), prevHash: before.tipHash, txs: [] });
  forged.certificate = { round: 0, signatures: [{ validator: byz.publicKey, signature: await signText(byz.privateKeyDer, voteMessage(CHAIN, "precommit", next, 0, forged.hash)) }] };
  res = await post(target, "/block", forged, tlsOf(3));
  assert.equal(res.status, 400);
  assert.equal(res.body.code, "NO_QUORUM", "a block without a 2/3 certificate is rejected");

  // 4. The same block claiming the honest validators also signed it (with the Byzantine key).
  forged.certificate.signatures.push(...await Promise.all(validators.slice(0, 3).map(async (v) => ({ validator: v.publicKey, signature: await signText(byz.privateKeyDer, voteMessage(CHAIN, "precommit", next, 0, forged.hash)) }))));
  res = await post(target, "/block", forged, tlsOf(3));
  assert.equal(res.status, 400);
  assert.equal(res.body.code, "BAD_CERTIFICATE", "certificate signatures impersonating honest validators are rejected");

  // 5. A conflicting block at an already committed height.
  const committed = (await get(target, "/blocks?from=1&limit=1"))[0];
  const rival = buildBlock({ height: 1, timestamp: committed.timestamp + 1, prevHash: committed.prevHash, txs: [] });
  rival.certificate = { round: 0, signatures: [{ validator: byz.publicKey, signature: await signText(byz.privateKeyDer, voteMessage(CHAIN, "precommit", 1, 0, rival.hash)) }] };
  assert.notEqual(rival.hash, committed.hash);
  for (const url of urls) {
    res = await post(url, "/block", rival, tlsOf(3));
    assert.equal(res.body.accepted, false, `the rival block at height 1 is not adopted by ${url}`);
  }
  for (const url of urls) assert.equal((await get(url, "/blocks?from=1&limit=1"))[0].hash, committed.hash, "height 1 is unchanged");
  const afterForgeries = await assertOneLedger();
  assert.equal(afterForgeries.tipHash, before.tipHash, "no forgery moved the tip");

  // 6. Two conflicting precommits from the Byzantine validator for one height and round (double signing).
  //    They are relayed by an honest node's TLS identity: anyone may carry signed consensus messages.
  const h = afterForgeries.height + 1;
  const [hashA, hashB] = [randomBytes(32).toString("hex"), randomBytes(32).toString("hex")];
  for (const blockHash of [hashA, hashB]) {
    const signature = await signText(byz.privateKeyDer, voteMessage(CHAIN, "precommit", h, 0, blockHash));
    res = await post(target, "/consensus", { kind: "vote", payload: { type: "precommit", height: h, round: 0, blockHash, validator: byz.publicKey, signature } }, honest());
    assert.equal(res.status, 200, `double-signed precommit accepted for evidence: ${JSON.stringify(res.body)}`);
  }
  await transfer(alice, bob.address, "1", 1); // gives the honest proposer a block to carry the evidence
  const punished = await waitFor(async () => {
    const all = await Promise.all(urls.map((u) => get(u, "/validators")));
    const entries = all.map((info) => info.validators.find((v) => v.publicKey === byz.publicKey));
    return entries.every((e) => e?.jailed === true) ? entries : null;
  }, "double signer jailed on every honest node", 90_000);
  const slashed = (BigInt(validators[3].stake ?? "1000000000") * 95n) / 100n;
  for (const e of punished) assert.equal(BigInt(e.stake), slashed, "double signer loses 5% of its stake");

  // 7. A flood of invalid signatures gets the Byzantine TLS identity banned by the target node.
  let banned = false;
  //    Votes are aimed at the node's current height, where signatures are checked (future heights only trigger sync).
  for (let i = 0; i < 60 && !banned; i++) {
    const current = (await status(urls[1])).height + 1;
    banned = await post(urls[1], "/consensus", { kind: "vote", payload: { type: "prevote", height: current, round: 0, blockHash: "d".repeat(64), validator: validators[0].publicKey, signature: realSig } }, tlsOf(3))
      .then(() => false, () => true);
  }
  assert.ok(banned, "the peer sending invalid signatures is disconnected");
  assert.equal((await status(urls[1])).height >= h, true, "the node keeps serving honest peers after the ban");

  // 8. The honest network keeps finalizing on one ledger after every attack.
  await transfer(bob, alice.address, "1", 0);
  await assertOneLedger();
});
