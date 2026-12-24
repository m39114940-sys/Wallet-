// Deterministic mining simulation for GitHub Actions: one proposer node and three peer
// miners over an in-memory transport that mirrors the /mining/work and /mining/solution
// contract. No real devices, no network listeners, no Mainnet.
//
// Each simulated block goes through the same service code a live node uses: broker issue,
// WORK_ANNOUNCE, peer solve (locally re-derived target), WORK_SOLUTION, broker submit,
// registry accept, and nonce attachment to the exact candidate block.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { buildBlock } from "../chain/core.js";
import { MiningJobRegistry } from "../node/mining-job-contract.js";
import { MiningP2PService } from "../node/mining-p2p-service.js";
import { createWorkMessage } from "../node/p2p-mining-messages.js";

const chainId = "snn-mining-simulation";
const genesisHash = "cd".repeat(32);
const target = 1n << 250n;
const config = { chainId, powTarget: target.toString(16), powRetargetWindow: 0 };
const now = () => 1_700_000_001_000;

let suppressSolve = false;
const peers = ["peer-a", "peer-b", "peer-c"].map((peerId) => ({
  peerId,
  url: `https://${peerId}.test`,
  connected: true,
  service: new MiningP2PService({
    registry: new MiningJobRegistry(),
    chainId,
    genesisHash,
    selfNodeId: peerId,
    now,
  }),
}));

const proposer = new MiningP2PService({
  registry: new MiningJobRegistry(),
  chainId,
  genesisHash,
  selfNodeId: "proposer-node",
  now,
});

function peerOf(url) {
  return peers.find((peer) => peer.url === url);
}

// Transport: the proposer POSTs WORK_ANNOUNCE to /mining/work and the peer answers inline.
proposer.send = async (url, path, body) => {
  const peer = peerOf(url);
  if (suppressSolve) return new Promise((resolve) => setTimeout(() => resolve(true), 100));
  if (!peer || !peer.connected || path !== "/mining/work") return null;
  const answer = await peer.service.answerWorkRequest({
    peerId: "proposer-node",
    raw: body.message,
    config,
    currentTip: state.tip,
    expectedTarget: target,
  });
  if (answer.message?.type === "WORK_SOLUTION") {
    proposer.handleSolution({
      peerId: peer.peerId,
      raw: answer.message,
      config,
      currentTip: state.tip,
      expectedTarget: target,
    });
  }
  return answer;
};

const state = {
  tip: buildBlock({ height: 0, timestamp: 1_700_000_000_000, prevHash: "00".repeat(32), txs: [], evidence: [] }),
  blocks: [],
  peerBlocks: 0,
  localFallbacks: 0,
  stale: 0,
  duplicates: 0,
  tampered: 0,
  quota: 0,
  errors: [],
};

async function mineBlock(height) {
  const block = buildBlock({
    height,
    timestamp: state.tip.timestamp + 1_000,
    prevHash: state.tip.hash,
    txs: [],
    evidence: [],
  });
  const connected = peers.filter((peer) => peer.connected).map(({ peerId, url }) => ({ peerId, url }));
  try {
    const completed = await proposer.mineWithPeers({
      config,
      parent: state.tip,
      block,
      chain: [state.tip, block],
      peers: connected,
      timeoutMs: 2_000,
    });
    state.peerBlocks += 1;
    state.blocks.push(completed);
    state.tip = completed;
  } catch (error) {
    // Same behaviour as the live node: any failure falls back to local PoW.
    state.localFallbacks += 1;
    state.errors.push({ height, code: error?.code ?? "UNKNOWN" });
    const local = buildBlock({ ...block, timestamp: block.timestamp });
    state.blocks.push(local);
    state.tip = local;
  }
}

async function abuseChecks() {
  const height = state.tip.height + 1;
  const block = buildBlock({
    height,
    timestamp: state.tip.timestamp + 1_000,
    prevHash: state.tip.hash,
    txs: [],
    evidence: [],
  });
  const connected = peers.map(({ peerId, url }) => ({ peerId, url }));
  suppressSolve = true;
  const waiting = proposer.mineWithPeers({
    config,
    parent: state.tip,
    block,
    chain: [state.tip, block],
    peers: connected,
    timeoutMs: 2_000,
  }).catch(() => null);
  const jobId = [...proposer.pending.keys()][0];
  if (jobId === undefined) {
    state.errors.push({ stage: "abuse", code: "NO_PENDING_JOB" });
    await waiting;
    return;
  }
  const announce = {
    type: "WORK_ANNOUNCE",
    version: 1,
    chainId,
    genesisHash,
    senderNodeId: "proposer-node",
    messageId: "ef".repeat(32),
    sequence: 1,
    expiresAt: 1_700_000_030_000,
    hopCount: 0,
    jobId,
    height: block.height,
    parentHash: block.prevHash,
    merkleRoot: block.merkleRoot,
    timestamp: block.timestamp,
    target: target.toString(16),
    issuedAtJob: 1_700_000_000_000,
    expiresAtJob: 1_700_000_030_000,
  };
  const staleAnswer = await peers[0].service.answerWorkRequest({
    peerId: "proposer-node",
    raw: announce,
    config,
    currentTip: { ...state.tip, hash: "99".repeat(32) },
    expectedTarget: target,
  });
  if (staleAnswer.message?.reason === "MINING_JOB_STALE") state.stale += 1;

  const tamperedAnswer = await peers[0].service.answerWorkRequest({
    peerId: "proposer-node",
    raw: announce,
    config,
    currentTip: state.tip,
    expectedTarget: target << 4n >= (1n << 256n) ? target : 1n << 254n,
  });
  if (tamperedAnswer.message?.reason === "MINING_JOB_TARGET_MISMATCH") state.tampered += 1;

  const raw = createWorkMessage("WORK_SOLUTION", { jobId, nonce: 1, submissionId: jobId }, {
    chainId,
    genesisHash,
    senderNodeId: "peer-a",
    sequence: 1,
    ttlMs: 30_000,
    now: 1_700_000_000_000,
  });
  for (let i = 0; i < 40; i += 1) {
    const result = proposer.handleSolution({
      peerId: "peer-a",
      raw,
      config,
      currentTip: state.tip,
      expectedTarget: target,
    });
    state.lastAbuseReason = result.response?.reason ?? null;
    if (result.response?.reason === "MINING_BROKER_RATE_LIMITED") {
      state.quota += 1;
      break;
    }
  }
  proposer.close();
  await waiting.catch(() => null);
}

async function main() {
  // peer-c drops offline for heights 4..7, then returns.
  for (let height = 1; height <= 12; height += 1) {
    if (height === 4) peers[2].connected = false;
    if (height === 8) peers[2].connected = true;
    await mineBlock(height);
  }
  await abuseChecks();

  const report = {
    simulation: "mining-p2p",
    chainId,
    heights: state.blocks.length,
    peerMinedBlocks: state.peerBlocks,
    localFallbacks: state.localFallbacks,
    fallbackReasons: state.errors,
    staleWorkRejected: state.stale,
    tamperedTargetRejected: state.tampered,
    quotaRejectionsObserved: state.quota,
    lastAbuseReason: state.lastAbuseReason,
    checks: {
      allBlocksPeerMined: state.peerBlocks === state.blocks.length,
      noErrors: state.errors.length === 0,
      staleRejected: state.stale === 1,
      tamperedRejected: state.tampered === 1,
      quotaEnforced: state.quota === 1,
    },
  };
  const outPath = resolve(process.argv[2] ?? "artifacts/mining-simulation-report.json");
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
  if (!Object.values(report.checks).every(Boolean)) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
