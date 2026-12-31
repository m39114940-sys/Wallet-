// B122: real multi-node TCP evidence for phone mining security.
// Three ChainNodes run real HTTP servers over TLS sockets. An external phone
// miner (separate key and TLS identity) submits shares to /mining/solution.
// Attack cases: unsigned share, share signed by a non-peer key, replayed share,
// duplicate nonce, unknown peer certificate, oversized body and request flood.
// Evidence is written to evidence/b122-phone-mining-security.json.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ChainNode, createHttpServer } from "../node/chain-node.js";
import { buildBlock, createGenesisConfig, expectedTarget } from "../chain/core.js";
import { mine } from "../chain/pow.js";
import { generateValidatorKey, DEFAULT_STAKE } from "../node/tools.js";
import { createTlsIdentity, peerRequest } from "../node/tls.js";
import { createNodeIdentity } from "../node/identity.js";
import { createWorkMessage, signWorkMessage } from "../node/p2p-mining-messages.js";
import { miningSubmissionId } from "../node/mining-job-contract.js";
import { sha256Hex } from "../chain/crypto.js";

const CHAIN_ID = "b122-phone-mining";

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}
function close(server) {
  return new Promise((resolve) => server.close(resolve));
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function makeGenesis() {
  const keys = [await generateValidatorKey(), await generateValidatorKey()];
  return createGenesisConfig({
    chainId: CHAIN_ID,
    timestamp: 1_700_000_000_000,
    allocations: [],
    validators: keys.map((k) => ({ publicKey: k.publicKey, stake: DEFAULT_STAKE })),
    maxShareBps: 4000,
    rules: "hybrid-v1",
    powTarget: "0000" + "f".repeat(60),
  });
}

async function startNode(genesis, phoneTls, phoneIdentity, extraPins) {
  const dataDir = mkdtempSync(join(tmpdir(), "b122-node-"));
  const nodeIdentity = await createNodeIdentity();
  const node = new ChainNode({ dataDir, genesis, nodeIdentity, peerMining: true, log: () => {} });
  await node.init();
  node.pins = new Set([phoneTls.fingerprint, ...extraPins]);
  node.authenticatedPeerCertificates.set(phoneTls.fingerprint, "phone-miner");
  node.authenticatedPeers.set("phone-miner", { publicKey: phoneIdentity.publicKey, at: Date.now() });
  const serverTls = createTlsIdentity(`b122-node-${nodeIdentity.nodeId.slice(0, 8)}`);
  const server = createHttpServer(node, { key: serverTls.key, cert: serverTls.cert });
  const port = await listen(server);
  return { node, server, serverTls, port, dataDir, url: `https://127.0.0.1:${port}` };
}

async function stopNode(ctx) {
  await close(ctx.server);
  try { ctx.node.stop?.(); } catch {}
  try { await ctx.node.close(); } catch {}
  rmSync(ctx.dataDir, { recursive: true, force: true });
}

// Start a real job on the node and wait for the announce delivered to the phone miner.
async function startPhoneJob(ctx, genesis) {
  const svc = ctx.node.miningP2PService;
  const parent = ctx.node.tip;
  const parentRef = { height: parent.height, hash: parent.hash, timestamp: parent.timestamp };
  const block = buildBlock({
    height: parent.height + 1,
    timestamp: parent.timestamp + 1000,
    prevHash: parent.hash,
    txs: [],
    evidence: [],
  });
  const target = expectedTarget(genesis, parentRef, ctx.node.blocks, block.height);
  let announce = null;
  svc.send = async (url, path, body) => {
    assert.equal(path, "/mining/work");
    announce = body.message;
    return true;
  };
  const mining = svc.mineWithPeers({
    config: genesis,
    parent: parentRef,
    block,
    chain: ctx.node.blocks,
    peers: [{ peerId: "phone-miner", url: ctx.url }],
    timeoutMs: 8_000,
  });
  mining.catch(() => {});
  for (let i = 0; i < 200 && announce === null; i += 1) await sleep(5);
  assert.ok(announce, "phone miner received the WORK_ANNOUNCE");
  const nonce = mine({
    chainId: CHAIN_ID,
    height: block.height,
    parentHash: block.prevHash,
    merkleRoot: block.merkleRoot,
    timestamp: block.timestamp,
    target,
  }).nonce;
  return { announce, nonce, target, block, mining };
}

function buildSolution({ genesis, svc, jobId, nonce, senderNodeId = "phone-miner", submissionId = null }) {
  return createWorkMessage("WORK_SOLUTION", {
    jobId,
    nonce,
    submissionId: submissionId ?? miningSubmissionId(jobId, nonce),
  }, {
    chainId: CHAIN_ID,
    genesisHash: svc.genesisHash,
    senderNodeId,
    sequence: 1,
    ttlMs: 30_000,
  });
}

test("B122: 3 real nodes reject forged/unsigned/replayed phone shares and accept signed shares once", async () => {
  const genesis = await makeGenesis();
  const phoneTls = createTlsIdentity("b122-phone-miner");
  const phoneIdentity = await createNodeIdentity();
  const attackerIdentity = await createNodeIdentity();
  const strangerTls = createTlsIdentity("b122-stranger");
  const nodes = [];
  for (let i = 0; i < 3; i += 1) nodes.push(await startNode(genesis, phoneTls, phoneIdentity, [strangerTls.fingerprint]));
  const evidence = {
    batch: "B122",
    scope: "phone mining P2P share ingestion over real TLS/TCP with 3 nodes and an external phone miner",
    nodes: [],
  };
  try {
    for (let i = 0; i < nodes.length; i += 1) {
      const ctx = nodes[i];
      const pins = new Set([ctx.serverTls.fingerprint]);
      const post = (identity, body) => peerRequest({
        url: ctx.url, method: "POST", path: "/mining/solution", body,
        pins, identity, timeoutMs: 4_000,
      });
      const job = await startPhoneJob(ctx, genesis);
      const svc = ctx.node.miningP2PService;
      const message = buildSolution({ genesis, svc, jobId: job.announce.jobId, nonce: job.nonce });

      // 1) Unsigned share.
      const unsigned = await post(phoneTls, { message });
      assert.equal(unsigned.status, 403);
      assert.equal(unsigned.body.code, "MINING_PEER_SIGNATURE_REQUIRED");

      // 2) Share signed by a key that is not the authenticated peer key.
      const wrongSig = await signWorkMessage(message, attackerIdentity.privateKeyDer);
      const wrongKey = await post(phoneTls, { message, signature: wrongSig });
      assert.equal(wrongKey.status, 403);
      assert.equal(wrongKey.body.code, "MINING_PEER_SIGNATURE_INVALID");

      // 3) Pinned but unbound peer certificate.
      const unknown = await post(strangerTls, { message, signature: wrongSig });
      assert.equal(unknown.status, 403);
      assert.equal(unknown.body.code, "MINING_PEER_UNKNOWN");

      // 4) Valid signed share is accepted exactly once and completes the job.
      const signature = await signWorkMessage(message, phoneIdentity.privateKeyDer);
      const accepted = await post(phoneTls, { message, signature });
      assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
      assert.equal(accepted.body.accepted, true);
      const completed = await job.mining;
      assert.equal(completed.work.nonce, job.nonce);
      assert.equal(completed.work.target, job.target.toString(16));

      // 5) Replay of the exact share.
      const replay = await post(phoneTls, { message, signature });
      assert.equal(replay.status, 200);
      assert.equal(replay.body.accepted, false);
      assert.equal(replay.body.response.reason, "MINING_SOLUTION_DUPLICATE");

      // 6) Same nonce under a fresh submission id.
      const dupMessage = buildSolution({
        genesis, svc, jobId: job.announce.jobId, nonce: job.nonce,
        submissionId: sha256Hex(`b122-dup:${i}:${job.announce.jobId}:${job.nonce}`),
      });
      const dupSig = await signWorkMessage(dupMessage, phoneIdentity.privateKeyDer);
      const dup = await post(phoneTls, { message: dupMessage, signature: dupSig });
      assert.equal(dup.body.accepted, false);
      assert.equal(dup.body.response.reason, "MINING_SOLUTION_DUPLICATE");

      // 7) Oversized body is refused before queuing.
      const oversized = await post(phoneTls, { message, signature, pad: "x".repeat(70_000) });
      assert.equal(oversized.status, 413);
      assert.equal(oversized.body.code, "P2P_MESSAGE_TOO_LARGE");

      evidence.nodes.push({
        nodeId: ctx.node.nodeIdentity.nodeId,
        port: ctx.port,
        height: job.block.height,
        acceptedNonce: job.nonce,
        acceptedOnce: accepted.body.accepted === true,
        attacks: {
          unsignedShare: unsigned.body.code,
          wrongKeyShare: wrongKey.body.code,
          unknownPeer: unknown.body.code,
          replay: replay.body.response.reason,
          duplicateNonce: dup.body.response.reason,
          oversizedBody: oversized.body.code,
        },
      });
    }

    // 8) Flood on node 0: requests above the per-peer route burst get 429 and the node stays up.
    const floodNode = nodes[0];
    const pins = new Set([floodNode.serverTls.fingerprint]);
    const statuses = [];
    for (let i = 0; i < 30; i += 1) {
      const res = await peerRequest({
        url: floodNode.url, method: "POST", path: "/mining/solution",
        body: { message: null }, pins, identity: phoneTls, timeoutMs: 3_000,
      });
      statuses.push(res.status);
      if (res.status === 429) assert.equal(res.body.code, "P2P_ROUTE_RATE_LIMITED");
    }
    assert.ok(statuses.includes(429), "flood above the burst must be rate limited");
    const alive = await peerRequest({
      url: floodNode.url, path: "/status", pins, identity: phoneTls, timeoutMs: 3_000,
    });
    assert.equal(alive.status, 200, "node still serves after the flood");
    evidence.flood = {
      nodePort: floodNode.port,
      requests: statuses.length,
      rateLimited: statuses.filter((s) => s === 429).length,
      serverAliveAfterFlood: alive.status === 200,
    };

    // 9) False resource claim (phone claims healthy despite hot/low-battery) is paused fail-closed.
    const { PhoneMiningSupervisor } = await import("../node/phone-mining-supervisor.js");
    const liar = new PhoneMiningSupervisor({
      mode: "production",
      resourceAdapter: { read: () => ({ availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 1, charging: true, thermalState: "hot", cpuCount: 16 }) },
      thermalStopState: "warm",
    });
    liar.start({ jobId: "b".repeat(64), height: 1 });
    const claimed = liar.tick();
    assert.equal(claimed.action, "paused");
    assert.equal(claimed.reason, "PHONE_RESOURCE_STOP_THERMAL");
    evidence.falseResourceClaim = { action: claimed.action, reason: claimed.reason };

    const missingSignal = new PhoneMiningSupervisor({
      mode: "production",
      resourceAdapter: { read: () => ({ availableMemoryBytes: 1000, batteryLevel: 1, charging: true, thermalState: "normal", cpuCount: 8 }) },
    });
    missingSignal.start({ jobId: "c".repeat(64), height: 1 });
    const missing = missingSignal.tick();
    assert.equal(missing.action, "paused");
    evidence.missingDeviceSignal = { action: missing.action, reason: missing.reason };

    const outPath = fileURLToPath(new URL("../evidence/b122-phone-mining-security.json", import.meta.url));
    mkdirSync(join(outPath, ".."), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(evidence, null, 2)}\n`);
  } finally {
    for (const ctx of nodes) await stopNode(ctx);
  }
});
