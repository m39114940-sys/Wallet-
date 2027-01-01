// Piece 27 EVM load benchmark (manual / benchmark CI job only, not a unit test).
// Runs one in-process ChainNode with EVM enabled on a Testnet genesis and drives
// concurrent eth_sendRawTransaction calls plus block production/commit.
// Prints real measured numbers and exits non-zero if a documented bound is broken.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode } from "../node/node.js";
import { handleRpc } from "../node/jsonrpc.js";
import { applyBlock, createGenesisConfig } from "../chain/core.js";
import { generateValidatorKey, DEFAULT_STAKE } from "../node/tools.js";
import { BASE_PER_SNN, EVM_CHAIN_IDS } from "../evm/params.js";
import { signTransfer, senderOf } from "../evm/tx.js";

const EVM_CHAIN_ID = Number(EVM_CHAIN_IDS.testnet);
const EASY_TARGET = "0000" + "f".repeat(60);
const SENDERS = 4;
const BURST_TOTAL = 600;
const BURST_PER_SENDER = 150;
const ROUNDS = 5;
const ROUND_TOTAL = 200;
const ROUND_PER_SENDER = ROUND_TOTAL / SENDERS;
const GAS_LIMIT = 100_000n;
const EFFECTIVE_MAX_MEMPOOL_BYTES = 8 * 1024 * 1024;
const MAX_EVM_MEMPOOL_ENTRIES = 5000;
const EXPECTED_PENDING_LIMIT = 256;

const RUNTIME = "0x6000358060005560005260206000f3";
const initcodeFor = (runtimeHex) => {
  const runtime = runtimeHex.slice(2);
  const len = runtime.length / 2;
  return "0x60" + len.toString(16).padStart(2, "0") + "80" + "600b" + "6000" + "39" + "6000" + "f3" + runtime;
};
const rawOf = (tx) => "0x" + Buffer.from(tx.serialize()).toString("hex");
const keyOf = (seedByte) => {
  const key = new Uint8Array(32);
  key[31] = seedByte;
  return key;
};
const addressOf = (key) => senderOf(signTransfer({
  privateKey: key, nonce: 0, gasLimit: 21_000n, to: "0x1111111111111111111111111111111111111111", value: BASE_PER_SNN,
}));

async function rpc(node, method, params) {
  const out = handleRpc(node, { jsonrpc: "2.0", id: 1, method, params });
  return out && typeof out.then === "function" ? await out : out;
}

async function sendRaw(node, raw) {
  const out = await rpc(node, "eth_sendRawTransaction", [raw]);
  return out;
}

async function produceBlock(node, genesis) {
  const block = await node.assemble([]);
  const next = await applyBlock(node.state, block, node.tip, genesis, node.blocks);
  await node.commitBlock(block, next);
  return block;
}

async function drainMempool(node, genesis, counters) {
  let blocks = 0;
  while (node.evmMempool.size > 0) {
    const block = await produceBlock(node, genesis);
    counters.evmTxsCommitted += (block.evmTxs ?? []).length;
    blocks += 1;
    if (blocks > 100) throw new Error("EVM mempool did not drain within 100 blocks");
  }
  return blocks;
}

function memSnapshot(node) {
  return {
    entries: node.evmMempool.size,
    bytes: node.evmMempoolBytes,
    pending: node.evmPendingSubmissions,
    bytesLimit: node.maxMempoolBytes,
  };
}

async function run() {
  const dir = mkdtempSync(join(tmpdir(), "snn-p27-evm-bench-"));
  const validatorKeys = await Promise.all(Array.from({ length: 4 }, () => generateValidatorKey()));
  const senderKeys = Array.from({ length: SENDERS }, (_, index) => keyOf(index + 1));
  const senderAddresses = senderKeys.map(addressOf);
  const genesis = createGenesisConfig({
    chainId: `snn-p27-evm-bench-${Date.now()}`,
    timestamp: 1_700_000_000_000,
    allocations: [],
    validators: validatorKeys.map((key) => ({ publicKey: key.publicKey, stake: DEFAULT_STAKE })),
    maxShareBps: 4000,
    rules: "hybrid-v1",
    powTarget: EASY_TARGET,
    stateRootV1: true,
    evmChainId: EVM_CHAIN_ID,
    evmAllocations: Object.fromEntries(senderAddresses.map((address) => [address, (100_000n * BASE_PER_SNN).toString()])),
  });
  const node = new ChainNode({ dataDir: dir, genesis });
  const counters = { evmTxsCommitted: 0 };
  const peaks = { entries: 0, bytes: 0, pending: 0 };
  const sample = () => {
    const snapshot = memSnapshot(node);
    peaks.entries = Math.max(peaks.entries, snapshot.entries);
    peaks.bytes = Math.max(peaks.bytes, snapshot.bytes);
    peaks.pending = Math.max(peaks.pending, snapshot.pending);
    if (snapshot.entries > MAX_EVM_MEMPOOL_ENTRIES) throw new Error("EVM mempool entry cap exceeded");
    if (snapshot.bytes > node.maxMempoolBytes) throw new Error("EVM mempool byte cap exceeded");
    if (snapshot.pending > EXPECTED_PENDING_LIMIT) throw new Error("EVM pending queue cap exceeded");
  };
  try {
    await node.init();
    const rssStart = process.memoryUsage().rss;

    // Deploy the storage contract once and commit it into confirmed state.
    const deployTx = signTransfer({
      privateKey: senderKeys[0], nonce: 0, gasLimit: 600_000n, to: null, value: 0n,
      data: initcodeFor(RUNTIME), chainId: EVM_CHAIN_IDS.testnet,
    });
    const deploy = await sendRaw(node, rawOf(deployTx));
    if (deploy.error) throw new Error("contract deploy rejected: " + JSON.stringify(deploy.error));
    const deployBlock = await produceBlock(node, genesis);
    counters.evmTxsCommitted += (deployBlock.evmTxs ?? []).length;
    const receipt = await rpc(node, "eth_getTransactionReceipt", [deploy.result]);
    if (!receipt.result?.contractAddress) throw new Error("contract deploy has no receipt address");
    const contract = receipt.result.contractAddress;

    const nextNonce = senderKeys.map((_, index) => (index === 0 ? 1 : 0));
    const rawCall = (keyIndex, nonce) => rawOf(signTransfer({
      privateKey: senderKeys[keyIndex], nonce, gasLimit: GAS_LIMIT, to: contract, value: 0n,
      data: "0x" + "00".repeat(31) + "07", chainId: EVM_CHAIN_IDS.testnet,
    }));

    // Burst: exceed the async admission queue to prove it bounds memory and fails closed.
    const burstEntries = [];
    for (let i = 0; i < BURST_PER_SENDER; i += 1) {
      for (let sender = 0; sender < SENDERS; sender += 1) {
        burstEntries.push({ sender, nonce: nextNonce[sender]++, raw: rawCall(sender, nextNonce[sender] - 1) });
      }
    }
    const burstStarted = performance.now();
    const burstPromises = burstEntries.map((entry) => sendRaw(node, entry.raw));
    const burstMaxPending = node.evmPendingSubmissions;
    sample();
    const burstResults = await Promise.all(burstPromises);
    const burstSeconds = (performance.now() - burstStarted) / 1000;
    const acceptedBySender = Array.from({ length: SENDERS }, () => []);
    const burstReasons = {};
    let burstAccepted = 0;
    for (let i = 0; i < burstResults.length; i += 1) {
      const result = burstResults[i];
      if (result && result.error === undefined) {
        burstAccepted += 1;
        acceptedBySender[burstEntries[i].sender].push(burstEntries[i].nonce);
      } else {
        const reason = result?.error?.data?.reason ?? result?.error?.message ?? "unknown";
        burstReasons[reason] = (burstReasons[reason] ?? 0) + 1;
      }
    }
    // Accepted entries have sequential nonces per sender; continue after the accepted prefix.
    const acceptedNonces = Array.from({ length: SENDERS }, () => 0);
    for (let sender = 0; sender < SENDERS; sender += 1) {
      const accepted = acceptedBySender[sender];
      acceptedNonces[sender] = accepted.length === 0 ? nextNonce[sender] - BURST_PER_SENDER : Math.max(...accepted) + 1;
    }
    sample();
    const burstDrainStarted = performance.now();
    const burstBlocks = await drainMempool(node, genesis, counters);
    const burstDrainSeconds = (performance.now() - burstDrainStarted) / 1000;
    sample();
    if (burstAccepted !== EXPECTED_PENDING_LIMIT) {
      throw new Error(`expected ${EXPECTED_PENDING_LIMIT} burst admissions, got ${burstAccepted}`);
    }
    if (burstReasons.EVM_ADMISSION_QUEUE_FULL !== BURST_TOTAL - EXPECTED_PENDING_LIMIT) {
      throw new Error("burst rejections did not use EVM_ADMISSION_QUEUE_FULL: " + JSON.stringify(burstReasons));
    }

    // Sustained concurrent rounds: each wave stays under the pending queue cap, then
    // committed blocks drain the EVM mempool before the next wave starts.
    const rounds = [];
    let nonces = acceptedNonces.slice();
    for (let round = 0; round < ROUNDS; round += 1) {
      const roundEntries = [];
      for (let i = 0; i < ROUND_PER_SENDER; i += 1) {
        for (let sender = 0; sender < SENDERS; sender += 1) {
          const nonce = nonces[sender]++;
          roundEntries.push({ sender, nonce, raw: rawCall(sender, nonce) });
        }
      }
      const admissionStarted = performance.now();
      const promises = roundEntries.map((entry) => sendRaw(node, entry.raw));
      const roundMaxPending = node.evmPendingSubmissions;
      sample();
      const results = await Promise.all(promises);
      const admissionSeconds = (performance.now() - admissionStarted) / 1000;
      let accepted = 0;
      for (const result of results) {
        if (result && result.error === undefined) accepted += 1;
        else throw new Error("sustained admission rejected: " + JSON.stringify(result?.error));
      }
      if (accepted !== ROUND_TOTAL) throw new Error(`round ${round}: expected ${ROUND_TOTAL} accepted, got ${accepted}`);
      sample();
      const blockStarted = performance.now();
      const blocks = await drainMempool(node, genesis, counters);
      const blockSeconds = (performance.now() - blockStarted) / 1000;
      sample();
      rounds.push({
        round: round + 1,
        admitted: accepted,
        admissionMs: Math.round(admissionSeconds * 1000 * 100) / 100,
        admissionTps: Math.round(accepted / admissionSeconds),
        blocks,
        blockMs: Math.round(blockSeconds * 1000 * 100) / 100,
        totalMs: Math.round((admissionSeconds + blockSeconds) * 1000 * 100) / 100,
        pendingPeakObserved: roundMaxPending,
        mempoolEntriesAfterDrain: node.evmMempool.size,
      });
    }

    const memory = process.memoryUsage();
    const totalAdmitted = rounds.reduce((sum, round) => sum + round.admitted, 0);
    const totalSeconds = rounds.reduce((sum, round) => sum + (round.admissionMs + round.blockMs) / 1000, 0);
    const summary = {
      node: process.version,
      platform: process.platform,
      measured: {
        burst: {
          submitted: BURST_TOTAL,
          accepted: burstAccepted,
          rejected: BURST_TOTAL - burstAccepted,
          rejectionReasons: burstReasons,
          pendingLimit: EXPECTED_PENDING_LIMIT,
          pendingPeakObserved: burstMaxPending,
          admissionMs: Math.round(burstSeconds * 1000 * 100) / 100,
          blocksToDrain: burstBlocks,
          drainMs: Math.round(burstDrainSeconds * 1000 * 100) / 100,
          retainedEntriesAfterAdmission: burstAccepted,
        },
        sustained: {
          rounds,
          admittedTotal: totalAdmitted,
          evmTxsCommitted: counters.evmTxsCommitted,
          wallSeconds: Math.round(totalSeconds * 1000) / 1000,
          admittedTpsEndToEnd: Math.round(totalAdmitted / totalSeconds),
          mempoolBytesPeak: peaks.bytes,
          mempoolEntriesPeak: peaks.entries,
          pendingPeak: peaks.pending,
          mempoolBytesLimit: node.maxMempoolBytes,
          mempoolEntriesLimit: MAX_EVM_MEMPOOL_ENTRIES,
        },
        memory: {
          rssMbStart: Math.round(rssStart / 1024 / 1024 * 100) / 100,
          rssMbEnd: Math.round(memory.rss / 1024 / 1024 * 100) / 100,
          heapUsedMbEnd: Math.round(memory.heapUsed / 1024 / 1024 * 100) / 100,
          rssMbMaxObserved: Math.round(Math.max(rssStart, memory.rss) / 1024 / 1024 * 100) / 100,
        },
        nodeStatus: {
          height: node.tip.height,
          evmMempoolEntries: node.evmMempool.size,
          evmMempoolBytes: node.evmMempoolBytes,
          evmPendingSubmissions: node.evmPendingSubmissions,
        },
      },
      unmeasured: [
        "No multi-region or real-internet network latency",
        "No external JSON-RPC HTTP/TLS client overhead (in-process handleRpc)",
        "No validator consensus quorum voting; blocks are assembled/committed locally",
        "No disk-fsync latency isolation; commit includes normal node persistence",
      ],
      limits: {
        maxMempoolBytes: EFFECTIVE_MAX_MEMPOOL_BYTES,
        maxEvmMempoolEntries: MAX_EVM_MEMPOOL_ENTRIES,
        maxEvmPendingSubmissions: EXPECTED_PENDING_LIMIT,
      },
    };
    process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
  } finally {
    try { await node.close(); } catch {}
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

await run();
