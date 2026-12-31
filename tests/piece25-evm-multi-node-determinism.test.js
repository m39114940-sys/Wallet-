// Piece 25 part A: two-node EVM determinism conformance.
// Two independent ChainNode instances use fixed validator seeds, fixed EVM keys and
// fixed block timestamps. No timers, Date.now, network, or external RPC are used.
// Every block covers legacy, EIP-1559, EIP-2930, creation, calls, failing call (invalid
// opcode), out-of-gas and revert. Three fresh rounds from the same genesis must match.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode } from "../node/node.js";
import { handleRpc } from "../node/jsonrpc.js";
import { applyBlock, attachStateRoot, buildBlock, blockHashOf } from "../chain/core.js";
import { withWork } from "../chain/core.js";
import { receiptsOfBlock, receiptsRootOf, logsBloomOfReceipts } from "../chain/receipts.js";
import {
  INITCODE_INVALID,
  INITCODE_REVERT,
  INITCODE_STORE_AND_LOG,
  SENDER,
  TOPIC,
  WORD_7,
  WORD_9,
  ZERO_WORD,
  blockTimestamp,
  bytesHex,
  certify,
  contractAddressOf,
  makeGenesis,
  raw1559,
  raw2930,
  rawLegacy,
} from "./piece25-evm-fixtures.js";

const rpc = (node, method, params) => handleRpc(node, { jsonrpc: "2.0", id: 1, method, params });
const quantity = (n) => "0x" + BigInt(n).toString(16);
const dataHex = (value) => (typeof value === "string" && value.startsWith("0x") ? value : "0x" + value);
const bytesOfHex = (value) => Buffer.from(String(value).replace(/^0x/, ""), "hex");

function assertSameBytes(left, right, label) {
  const a = bytesOfHex(left);
  const b = bytesOfHex(right);
  assert.ok(a.length > 0, `${label}: left must not be empty`);
  assert.deepEqual(a, b, label);
}

function makeTransactions() {
  const contractA = contractAddressOf(SENDER, 0);
  const contractRevert = contractAddressOf(SENDER, 3);
  const contractInvalid = contractAddressOf(SENDER, 4);
  return {
    contractA,
    contractRevert,
    contractInvalid,
    batches: [
      { height: 1, raws: [rawLegacy({ nonce: 0, to: null, data: INITCODE_STORE_AND_LOG, gasLimit: 600_000n })] },
      { height: 2, raws: [raw1559({ nonce: 1, to: contractA, data: WORD_7, gasLimit: 300_000n })] },
      {
        height: 3,
        raws: [
          raw2930({
            nonce: 2,
            to: contractA,
            data: WORD_9,
            gasLimit: 300_000n,
            accessList: [{ address: contractA, storageKeys: [ZERO_WORD] }],
          }),
        ],
      },
      {
        height: 4,
        raws: [
          rawLegacy({ nonce: 3, to: null, data: INITCODE_REVERT, gasLimit: 600_000n }),
          raw1559({ nonce: 4, to: null, data: INITCODE_INVALID, gasLimit: 600_000n }),
        ],
      },
      {
        height: 5,
        raws: [
          rawLegacy({ nonce: 5, to: contractRevert, data: "0x", gasLimit: 100_000n }),
          raw1559({ nonce: 6, to: contractInvalid, data: "0x", gasLimit: 100_000n }),
          // 21,140 intrinsic + 860 execution gas: SSTORE runs out of gas.
          rawLegacy({ nonce: 7, to: contractA, data: WORD_7, gasLimit: 22_000n }),
        ],
      },
    ],
  };
}

async function submitAndCommitIndependently(node, genesis, height, raws) {
  const hashes = [];
  for (const raw of raws) {
    const sent = await rpc(node, "eth_sendRawTransaction", [raw]);
    assert.equal(sent.error, undefined, JSON.stringify(sent.error));
    hashes.push(sent.result);
  }
  const evmTxs = node.selectEvmTxs();
  assert.equal(evmTxs.length, raws.length, "all submitted entries must be selected");
  assert.equal(node.tip.height, height - 1);
  const draft = buildBlock({
    height,
    timestamp: blockTimestamp(height),
    prevHash: node.tip.hash,
    txs: [],
    evidence: [],
    evmTxs,
  });
  const sealed = await attachStateRoot(node.state, draft, node.tip, genesis, node.blocks);
  const worked = withWork(sealed, genesis, node.tip, node.blocks);
  const certified = await certify(worked, genesis);
  const next = await applyBlock(node.state, worked, node.tip, genesis, node.blocks);
  await node.commitBlock(certified, next);
  return { block: certified, hashes };
}

async function blockArtifacts(node, block, txHashes) {
  const number = quantity(block.height);
  const headerRes = await rpc(node, "eth_getBlockByNumber", [number, false]);
  assert.equal(headerRes.error, undefined, JSON.stringify(headerRes.error));
  const header = headerRes.result;
  const fullRes = await rpc(node, "eth_getBlockByNumber", [number, true]);
  assert.equal(fullRes.error, undefined, JSON.stringify(fullRes.error));
  const fullBlock = fullRes.result;
  const receipts = [];
  const transactions = [];
  for (const hash of txHashes) {
    const receiptRes = await rpc(node, "eth_getTransactionReceipt", [hash]);
    assert.equal(receiptRes.error, undefined, JSON.stringify(receiptRes.error));
    assert.ok(receiptRes.result, `missing receipt for ${hash}`);
    receipts.push(receiptRes.result);
    const txRes = await rpc(node, "eth_getTransactionByHash", [hash]);
    assert.equal(txRes.error, undefined, JSON.stringify(txRes.error));
    assert.ok(txRes.result, `missing transaction for ${hash}`);
    transactions.push(txRes.result);
  }
  assert.deepEqual(receipts.map((receipt) => receipt.transactionHash), txHashes);
  assert.deepEqual(transactions.map((tx) => tx.hash), txHashes);
  assert.equal(header.hash, dataHex(block.hash));
  assert.equal(header.stateRoot, dataHex(block.stateRoot));
  assert.equal(header.receiptsRoot, receiptsRootOf(receipts));
  assert.equal(header.logsBloom, logsBloomOfReceipts(receipts));
  assert.equal(BigInt(header.gasUsed), receipts.reduce((sum, receipt) => sum + BigInt(receipt.gasUsed), 0n));
  assert.deepEqual(fullBlock.transactions, transactions);
  const derived = receiptsOfBlock(block, node.evmResultsByHash.get(block.hash));
  assert.deepEqual(receipts, derived.map((item) => item.receipt));
  return {
    height: block.height,
    blockHash: header.hash,
    parentHash: header.parentHash,
    stateRoot: header.stateRoot,
    tipStateRoot: dataHex(node.tip.stateRoot),
    evmRoot: node.state.evm.root(),
    receiptsRoot: header.receiptsRoot,
    logsBloom: header.logsBloom,
    gasUsed: header.gasUsed,
    txHashes,
    receipts,
    transactions,
    fullBlock,
    header,
  };
}

async function runRound(genesis, round) {
  const dirs = [mkdtempSync(join(tmpdir(), `snn-p25-det-${round}-a-`)), mkdtempSync(join(tmpdir(), `snn-p25-det-${round}-b-`))];
  const nodes = dirs.map((dataDir) => new ChainNode({ dataDir, genesis }));
  await Promise.all(nodes.map((node) => node.init()));
  try {
    const { contractA, contractRevert, contractInvalid, batches } = makeTransactions();
    const artifacts = [];
    for (const { height, raws } of batches) {
      const results = [];
      for (const node of nodes) results.push(await submitAndCommitIndependently(node, genesis, height, raws));
      assert.deepEqual(results[0].hashes, results[1].hashes, `tx hashes differ at height ${height}`);
      assert.deepEqual(results[0].block, results[1].block, `block bytes differ at height ${height}`);
      assertSameBytes(results[0].block.stateRoot, results[1].block.stateRoot, `state root differs at height ${height}`);
      assertSameBytes(results[0].block.hash, results[1].block.hash, `block hash differs at height ${height}`);
      const snapshots = [];
      for (let i = 0; i < nodes.length; i++) {
        snapshots.push(await blockArtifacts(nodes[i], results[i].block, results[i].hashes));
      }
      assertSameBytes(snapshots[0].stateRoot, snapshots[1].stateRoot, `header state root differs at height ${height}`);
      assertSameBytes(snapshots[0].tipStateRoot, snapshots[1].tipStateRoot, `tip state root differs at height ${height}`);
      assertSameBytes(snapshots[0].evmRoot, snapshots[1].evmRoot, `EVM root differs at height ${height}`);
      assertSameBytes(snapshots[0].receiptsRoot, snapshots[1].receiptsRoot, `receipts root differs at height ${height}`);
      assertSameBytes(snapshots[0].logsBloom, snapshots[1].logsBloom, `logs bloom differs at height ${height}`);
      for (let i = 0; i < raws.length; i++) {
        assert.deepEqual(snapshots[0].receipts[i], snapshots[1].receipts[i], `receipt ${i} differs at height ${height}`);
        assert.deepEqual(snapshots[0].transactions[i], snapshots[1].transactions[i], `tx ${i} differs at height ${height}`);
      }
      assert.deepEqual(snapshots[0], snapshots[1], `RPC artifacts differ at height ${height}`);
      artifacts.push(snapshots[0]);
    }

    // Scenario assertions: accepted, failed and reverted calls all have deterministic receipts.
    const r1 = artifacts[0].receipts[0];
    assert.equal(r1.status, "0x1");
    assert.equal(r1.to, null);
    assert.equal(r1.contractAddress, contractA);
    assert.equal(artifacts[0].transactions[0].type, "0x0");

    const r2 = artifacts[1].receipts[0];
    assert.equal(r2.status, "0x1");
    assert.equal(r2.logs.length, 1);
    assert.equal(r2.logs[0].address, contractA);
    assert.deepEqual(r2.logs[0].topics, [TOPIC]);
    assert.equal(r2.logs[0].data, WORD_7);
    assert.equal(artifacts[1].transactions[0].type, "0x2");
    assert.notEqual(artifacts[1].logsBloom, "0x" + "00".repeat(256));

    const r3 = artifacts[2].receipts[0];
    assert.equal(r3.status, "0x1");
    assert.equal(r3.type, "0x1");
    assert.equal(r3.logs.length, 1);
    assert.equal(artifacts[2].transactions[0].accessList[0].address, contractA);
    assert.deepEqual(artifacts[2].transactions[0].accessList[0].storageKeys, [ZERO_WORD]);

    const block4 = artifacts[3].receipts;
    assert.equal(block4[0].status, "0x1");
    assert.equal(block4[0].contractAddress, contractRevert);
    assert.equal(block4[1].status, "0x1");
    assert.equal(block4[1].contractAddress, contractInvalid);

    const block5 = artifacts[4].receipts;
    assert.deepEqual(block5.map((receipt) => receipt.status), ["0x0", "0x0", "0x0"]);
    for (const receipt of block5) assert.equal(receipt.logs.length, 0);
    assert.ok(BigInt(block5[0].gasUsed) > 21_000n && BigInt(block5[0].gasUsed) < 100_000n, "revert uses partial gas");
    assert.equal(BigInt(block5[1].gasUsed), 100_000n, "invalid opcode consumes the gas limit");
    assert.equal(BigInt(block5[2].gasUsed), 22_000n, "out-of-gas consumes the gas limit");

    // State is identical on both nodes; failed calls changed no storage.
    for (const node of nodes) {
      assert.equal(node.state.evm.getStorage(contractA, "0x00"), WORD_9);
      assert.equal(node.state.evm.getStorage(contractRevert, "0x00"), ZERO_WORD);
      assert.equal(node.state.evm.get(SENDER).nonce, 8);
    }
    assert.deepEqual(artifacts, artifacts.map((artifact) => JSON.parse(JSON.stringify(artifact))));
    return artifacts;
  } finally {
    for (const node of nodes) {
      try { await node.close(); } catch {}
    }
    for (const dir of dirs) {
      try { rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  }
}

test("two independent nodes build identical EVM blocks across three runs from the same starting state", async () => {
  const genesis = makeGenesis("snn-piece25-determinism");
  const rounds = [];
  for (let round = 0; round < 3; round++) rounds.push(await runRound(genesis, round));
  assert.deepEqual(rounds[0], rounds[1], "round 2 artifacts differ from round 1");
  assert.deepEqual(rounds[0], rounds[2], "round 3 artifacts differ from round 1");
  assert.equal(rounds[0].length, 5);
});

async function commitOrdered(node, genesis) {
  const { batches } = makeTransactions();
  const blocks = [];
  for (const { height, raws } of batches) {
    const result = await submitAndCommitIndependently(node, genesis, height, raws);
    blocks.push(result.block);
  }
  return blocks;
}

test("out-of-order and duplicate block delivery ends on the same state root, and divergence fails closed with BAD_STATE_ROOT", async () => {
  const genesis = makeGenesis("snn-piece25-delivery");
  const dirs = [
    mkdtempSync(join(tmpdir(), "snn-p25-order-builder-")),
    mkdtempSync(join(tmpdir(), "snn-p25-order-in-")),
    mkdtempSync(join(tmpdir(), "snn-p25-order-shuffled-")),
    mkdtempSync(join(tmpdir(), "snn-p25-order-bad-")),
  ];
  const [builder, inOrder, shuffled, badNode] = dirs.map((dataDir) => new ChainNode({ dataDir, genesis }));
  await Promise.all([builder, inOrder, shuffled, badNode].map((node) => node.init()));
  try {
    const blocks = await commitOrdered(builder, genesis);
    assert.equal(blocks.length, 5);

    for (const block of blocks) {
      const result = await inOrder.receiveBlock(block);
      assert.equal(result.accepted, true);
      assert.equal(result.height, block.height);
    }

    const outcomes = [];
    for (const block of [blocks[4], blocks[3], blocks[1], blocks[0], blocks[0], blocks[2], blocks[1], blocks[1], blocks[2], blocks[3], blocks[4], blocks[4]]) {
      outcomes.push(await shuffled.receiveBlock(block));
    }
    assert.deepEqual(outcomes.slice(0, 3), [
      { accepted: false, reason: "behind, synced" },
      { accepted: false, reason: "behind, synced" },
      { accepted: false, reason: "behind, synced" },
    ]);
    assert.deepEqual(outcomes[3], { accepted: true, height: 1 });
    assert.deepEqual(outcomes[4], { accepted: false, reason: "known" });
    assert.deepEqual(outcomes[5], { accepted: false, reason: "behind, synced" });
    assert.deepEqual(outcomes[6], { accepted: true, height: 2 });
    assert.deepEqual(outcomes[7], { accepted: false, reason: "known" });
    assert.deepEqual(outcomes[8], { accepted: true, height: 3 });
    assert.deepEqual(outcomes[9], { accepted: true, height: 4 });
    assert.deepEqual(outcomes[10], { accepted: true, height: 5 });
    assert.deepEqual(outcomes[11], { accepted: false, reason: "known" });

    assert.equal(builder.tip.height, 5);
    assert.equal(inOrder.tip.height, 5);
    assert.equal(shuffled.tip.height, 5);
    assertSameBytes(builder.tip.stateRoot, inOrder.tip.stateRoot, "ordered receiver state root");
    assertSameBytes(builder.tip.stateRoot, shuffled.tip.stateRoot, "shuffled receiver state root");
    assertSameBytes(shuffled.state.evm.root(), inOrder.state.evm.root(), "shuffled EVM root");
    assert.equal(shuffled.tip.hash, inOrder.tip.hash);
    // Compare receipts and transactions for every transaction through RPC on both receivers.
    for (const block of blocks) {
      const header = (await rpc(builder, "eth_getBlockByNumber", [quantity(block.height), false])).result;
      for (const hash of header.transactions) {
        assert.deepEqual(await rpc(inOrder, "eth_getTransactionReceipt", [hash]), await rpc(shuffled, "eth_getTransactionReceipt", [hash]));
        assert.deepEqual(await rpc(inOrder, "eth_getTransactionByHash", [hash]), await rpc(shuffled, "eth_getTransactionByHash", [hash]));
      }
    }

    // Divergence: a validly certified block with a wrong state root must fail closed.
    const good = blocks[0];
    const wrongRoot = "0x" + "ff".repeat(32);
    const badDraft = { ...good, stateRoot: wrongRoot };
    badDraft.hash = blockHashOf(badDraft);
    const badBlock = await certify(badDraft, genesis);
    const rootBefore = badNode.state.evm.root();
    await assert.rejects(
      () => badNode.receiveBlock(badBlock),
      (error) => {
        assert.equal(error.code, "BAD_STATE_ROOT");
        return true;
      },
    );
    assert.equal(badNode.tip.height, 0);
    assert.equal(badNode.blocks.length, 1);
    assert.equal(badNode.state.evm.root(), rootBefore);
    assert.equal(dataHex(badNode.tip.hash), (await rpc(badNode, "eth_getBlockByNumber", ["latest", false])).result.hash);
  } finally {
    for (const node of [builder, inOrder, shuffled, badNode]) {
      try { await node.close(); } catch {}
    }
    for (const dir of dirs) {
      try { rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  }
});
