import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { HybridPeerTransport, channelPacketFromBase64 } from "../node/hybrid-mining-transport.js";
import { RewardLedger } from "../node/reward-security.js";

const here = import.meta.dirname ?? ".";
const transportModule = pathToFileURL(join(here, "../node/hybrid-mining-transport.js")).href;
const mlkemModule = pathToFileURL(join(here, "../chain/pqc/mlkem768.js")).href;
const CHAIN = "b34-multi-process-chain";

function runChild({ minerId, jobId, nonce, forged }, parentKeys) {
  const source = `
    (async () => {
      const { x25519 } = await import("@noble/curves/ed25519.js");
      const { generateKeyPairSync, sign } = await import("node:crypto");
      const m = await import(${JSON.stringify(transportModule)});
      const mlkem = await import(${JSON.stringify(mlkemModule)});
      const sk = x25519.utils.randomSecretKey();
      const pk = x25519.getPublicKey(sk);
      const kem = mlkem.keygen();
      const localKeys = { x25519PublicKey: pk, mlkemPublicKey: kem.publicKey };
      const localSecret = { x25519SecretKey: sk, mlkemSecretKey: kem.secretKey };
      const minerId = ${JSON.stringify(minerId)};
      const jobId = ${JSON.stringify(jobId)};
      const nonce = ${Number(nonce)};
      const forged = ${forged ? "true" : "false"};
      const kp = generateKeyPairSync("ed25519");
      const pubHex = kp.publicKey.export({ type: "spki", format: "der" }).slice(-32).toString("hex");
      const signer = forged ? generateKeyPairSync("ed25519").privateKey : kp.privateKey;
      const t = new m.HybridPeerTransport({ localKeys, localSecret });
      t.handshake("PARENT", JSON.parse(process.env.PARENT_KEYS));
      const msg = minerId + ":" + jobId + ":" + nonce;
      const sig = sign(null, Buffer.from(msg, "utf8"), signer).toString("hex");
      const pkt = t.seal("PARENT", msg, { chainId: ${JSON.stringify(CHAIN)} });
      console.log(JSON.stringify({ minerId, nonce, keys: localKeys, pubHex, sig, packetB64: m.channelPacketToBase64(pkt) }));
    })().catch((e) => { console.error(e && e.stack ? e.stack : String(e)); process.exit(1); });
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", source], {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        PARENT_KEYS: JSON.stringify(parentKeys),
        MINER_ID: minerId,
        JOB_ID: jobId,
        NONCE: String(nonce),
        FORGED: forged ? "1" : "0",
      },
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      reject(new Error("child process timed out"));
    }, 30_000);
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", (e) => finish(reject, e));
    child.on("close", (code) => {
      if (code !== 0) { finish(reject, new Error("child exited " + code + ": " + stderr)); return; }
      const line = stdout.trim().split("\n").filter(Boolean).pop();
      try { finish(resolve, JSON.parse(line)); }
      catch { finish(reject, new Error("bad child output: " + stdout + " " + stderr)); }
    });
  });
}

async function makeKeys() {
  const { x25519 } = await import("@noble/curves/ed25519.js");
  const sk = x25519.utils.randomSecretKey();
  const pk = x25519.getPublicKey(sk);
  const mlkem = await import("../chain/pqc/mlkem768.js");
  const kem = mlkem.keygen();
  return {
    keys: { x25519PublicKey: pk, mlkemPublicKey: kem.publicKey },
    secret: { x25519SecretKey: sk, mlkemSecretKey: kem.secretKey },
  };
}

test("B34: multi-process mining proof (10+ real processes)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "b34-multi-process-"));
  try {
    const parentKeys = await makeKeys();
    const now = Date.now();
    const honestSpecs = Array.from({ length: 10 }, (_, i) => ({
      minerId: `miner-${i}`,
      jobId: `job-honest-${i}`,
      nonce: 0,
      forged: false,
      expiresAt: now + 10 * 60_000,
    }));
    const forgedSpec = {
      minerId: "miner-forged",
      jobId: "job-forged",
      nonce: 0,
      forged: true,
      expiresAt: now + 10 * 60_000,
    };
    const staleSpec = {
      minerId: "miner-stale",
      jobId: "job-stale",
      nonce: 0,
      forged: false,
      expiresAt: now - 1_000,
    };
    const specs = [...honestSpecs, forgedSpec, staleSpec];

    // Every miner runs in its own real OS process. The child only emits a
    // hybrid-encrypted, signed share; the parent verifies it as the coordinator.
    const children = await Promise.all(specs.map((spec) => runChild(spec, parentKeys.keys)));
    assert.equal(children.length, specs.length);
    assert.ok(children.length >= 10);

    const parent = new HybridPeerTransport({
      localKeys: parentKeys.keys,
      localSecret: parentKeys.secret,
      chainId: CHAIN,
      requireSignedShares: true,
      submissionStorePath: join(dir, "shares.json"),
      rewardLedgerPath: join(dir, "reward-ledger.json"),
      rewardAuditPath: join(dir, "reward-audit.json"),
      now: () => Date.now(),
    });

    const accepted = [];
    const submissionByMiner = new Map();
    for (let i = 0; i < specs.length; i++) {
      const spec = specs[i];
      const child = children[i];
      assert.equal(child.minerId, spec.minerId);
      parent.registerMiner(spec.minerId, child.pubHex);
      const job = parent.issueJob(spec.minerId, {
        jobId: spec.jobId,
        chainId: CHAIN,
        expiresAt: spec.expiresAt,
        nonceStart: 0,
        nonceCount: 10,
        shareWeight: 1,
      }, child.pubHex);
      assert.equal(job.jobId, spec.jobId);

      const pkt = channelPacketFromBase64(child.packetB64);
      const opened = parent.open(spec.minerId, pkt, { chainId: CHAIN });
      assert.equal(new TextDecoder().decode(opened), `${spec.minerId}:${spec.jobId}:${spec.nonce}`);
      submissionByMiner.set(spec.minerId, { jobId: spec.jobId, nonce: spec.nonce, sig: child.sig, pubHex: child.pubHex });
    }

    for (const spec of honestSpecs) {
      const sub = submissionByMiner.get(spec.minerId);
      const result = parent.submitShare(spec.minerId, sub.jobId, sub.nonce, sub.sig);
      assert.equal(result.accepted, true);
      accepted.push(spec.minerId);
    }
    assert.equal(accepted.length, 10);
    assert.equal(new Set(accepted).size, 10, "no cherry-picking: every distinct miner gets one accepted share");
    assert.equal(parent.rewardLedger.count(), 10, "each accepted share is paid exactly once");

    // Forged share: valid encryption and a signed share, but signed with a key
    // that does not match the registered miner identity.
    const forged = submissionByMiner.get(forgedSpec.minerId);
    assert.throws(
      () => parent.submitShare(forgedSpec.minerId, forged.jobId, forged.nonce, forged.sig),
      { code: "HYBRID_TRANSPORT_WRONG_KEY" },
    );
    // Stale share: the job lease has already expired at the coordinator.
    const stale = submissionByMiner.get(staleSpec.minerId);
    assert.throws(
      () => parent.submitShare(staleSpec.minerId, stale.jobId, stale.nonce, stale.sig),
      { code: "HYBRID_TRANSPORT_EXPIRED_LEASE" },
    );
    assert.equal(parent.rewardLedger.count(), 10, "rejected forged and stale shares pay nothing");

    // Restart: a fresh coordinator instance recovers from the durable files.
    const restarted = new HybridPeerTransport({
      localKeys: parentKeys.keys,
      localSecret: parentKeys.secret,
      chainId: CHAIN,
      requireSignedShares: true,
      submissionStorePath: join(dir, "shares.json"),
      rewardLedgerPath: join(dir, "reward-ledger.json"),
      rewardAuditPath: join(dir, "reward-audit.json"),
      now: () => Date.now(),
    });
    for (const spec of honestSpecs) restarted.registerMiner(spec.minerId, submissionByMiner.get(spec.minerId).pubHex);
    const first = submissionByMiner.get(honestSpecs[0].minerId);
    assert.throws(
      () => restarted.submitShare(honestSpecs[0].minerId, first.jobId, first.nonce, first.sig),
      { code: "HYBRID_TRANSPORT_REPLAYED_SHARE" },
    );
    const ledgerAfterRestart = new RewardLedger({ path: join(dir, "reward-ledger.json") });
    assert.equal(ledgerAfterRestart.count(), 10, "restart replay does not add a double credit");
    const creditKey = restarted.rewardLedger.keyFor({ minerId: honestSpecs[0].minerId, nonceStart: 0, nonceCount: 1 });
    assert.equal(restarted.rewardLedger.creditOnce(creditKey, { minerId: honestSpecs[0].minerId, units: 1 }).credited, false);
    assert.equal(restarted.rewardAuditTrail.verify().ok, true);
    assert.equal(restarted.rewardAuditTrail.read().length, 10);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
