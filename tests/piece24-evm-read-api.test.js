// Piece 24 part A: Ethereum read API compatibility on EVM-enabled chains.
// Covers block/tx lookup by hash and index, full transaction objects, feeHistory,
// maxPriorityFeePerGas, stable refusal reasons, and EVM-disabled fail-closed behavior.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFeeMarket1559Tx, createLegacyTx } from "@ethereumjs/tx";
import { ChainNode } from "../node/node.js";
import { handleRpc, RPC_ERRORS } from "../node/jsonrpc.js";
import { generateValidatorKey, DEFAULT_STAKE } from "../node/tools.js";
import { applyBlock, createGenesisConfig, voteMessage } from "../chain/core.js";
import { signText } from "../chain/crypto.js";
import { createTestnetCommon } from "../evm/engine.js";
import { BASE_PER_SNN, EVM_CHAIN_IDS, TESTNET_GAS_POLICY } from "../evm/params.js";
import { signTransfer } from "../evm/tx.js";
import { INTRINSIC_GAS } from "../evm/transfer.js";

const KEY1 = new Uint8Array(32);
KEY1[31] = 1;
const SENDER = "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf";
const RECIPIENT = "0x1111111111111111111111111111111111111111";
const EASY = "0000" + "f".repeat(60);
const TESTNET_ID = Number(EVM_CHAIN_IDS.testnet);
const GAS = TESTNET_GAS_POLICY.gasPriceBase;
const TIP = 500_000_000n;
const toHex = (n) => "0x" + BigInt(n).toString(16);

const keys = [];
for (let i = 0; i < 4; i++) keys.push(await generateValidatorKey());

function makeGenesis(stateRoot = true) {
  return createGenesisConfig({
    chainId: "snn-piece24-read",
    timestamp: 1_700_000_000_000,
    allocations: [],
    validators: keys.map((k) => ({ publicKey: k.publicKey, stake: DEFAULT_STAKE })),
    maxShareBps: 4000,
    rules: "hybrid-v1",
    powTarget: EASY,
    ...(stateRoot
      ? { stateRootV1: true, evmChainId: TESTNET_ID, evmAllocations: { [SENDER]: (100n * BASE_PER_SNN).toString() } }
      : {}),
  });
}

const rpc = (node, method, params) => handleRpc(node, { jsonrpc: "2.0", id: 1, method, params });

function legacyRaw(nonce) {
  const tx = signTransfer({
    privateKey: KEY1,
    nonce,
    gasLimit: INTRINSIC_GAS,
    to: RECIPIENT,
    value: BASE_PER_SNN,
    chainId: EVM_CHAIN_IDS.testnet,
  });
  return "0x" + Buffer.from(tx.serialize()).toString("hex");
}

function raw1559({ nonce, priorityFee }) {
  const tx = createFeeMarket1559Tx(
    {
      chainId: BigInt(TESTNET_ID),
      nonce: BigInt(nonce),
      maxFeePerGas: GAS * 2n,
      maxPriorityFeePerGas: priorityFee,
      gasLimit: INTRINSIC_GAS,
      to: Uint8Array.from(Buffer.from(RECIPIENT.slice(2), "hex")),
      value: BASE_PER_SNN,
      data: new Uint8Array(0),
      accessList: [],
    },
    { common: createTestnetCommon(EVM_CHAIN_IDS.testnet) },
  ).sign(KEY1);
  return "0x" + Buffer.from(tx.serialize()).toString("hex");
}

async function commitAssembled(node, genesis) {
  const block = await node.assemble([]);
  const next = await applyBlock(node.state, block, node.tip, genesis, node.blocks);
  const signatures = [];
  for (let i = 0; i < 3; i++) {
    signatures.push({
      validator: keys[i].publicKey,
      signature: await signText(keys[i].privateKeyDer, voteMessage(genesis.chainId, "precommit", block.height, 0, block.hash)),
    });
  }
  const certified = { ...block, certificate: { round: 0, signatures } };
  await node.commitBlock(certified, next);
  return certified;
}

async function withNode(genesis, fn) {
  const dir = mkdtempSync(join(tmpdir(), "snn-piece24-read-"));
  const node = new ChainNode({ dataDir: dir, genesis });
  await node.init();
  try {
    await fn(node);
  } finally {
    try { await node.close(); } catch {}
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

test("block and transaction reads by hash, number and index expose full objects and derived headers", async () => {
  const genesis = makeGenesis(true);
  await withNode(genesis, async (node) => {
    const legacyHash = rpc(node, "eth_sendRawTransaction", [legacyRaw(0)]).result;
    assert.equal(typeof legacyHash, "string");
    await commitAssembled(node, genesis);

    const first1559 = rpc(node, "eth_sendRawTransaction", [raw1559({ nonce: 1, priorityFee: 0n })]).result;
    const second1559 = rpc(node, "eth_sendRawTransaction", [raw1559({ nonce: 2, priorityFee: TIP })]).result;
    await commitAssembled(node, genesis);

    const block1 = rpc(node, "eth_getBlockByNumber", ["0x1", false]).result;
    const block1ByHash = rpc(node, "eth_getBlockByHash", [block1.hash, false]).result;
    assert.deepEqual(block1ByHash, block1);
    assert.equal(block1ByHash.number, "0x1");
    assert.equal(block1ByHash.transactions[0], legacyHash);
    assert.match(block1ByHash.receiptsRoot, /^0x[0-9a-f]{64}$/);
    assert.match(block1ByHash.logsBloom, /^0x[0-9a-f]{512}$/);

    const block2 = rpc(node, "eth_getBlockByNumber", ["0x2", false]).result;
    assert.equal(block2.transactions.length, 2);
    assert.equal(rpc(node, "eth_getBlockByHash", [block2.hash.toUpperCase().replace("0X", "0x"), false]).result.hash, block2.hash);

    const fullByNumber = rpc(node, "eth_getBlockByNumber", ["0x2", true]).result;
    const fullByHash = rpc(node, "eth_getBlockByHash", [block2.hash, true]).result;
    assert.deepEqual(fullByHash, fullByNumber);
    assert.equal(fullByNumber.transactions.length, 2);
    assert.equal(fullByNumber.transactions[0].hash, first1559);
    assert.equal(fullByNumber.transactions[1].hash, second1559);
    assert.equal(fullByNumber.transactions[0].type, "0x2");
    assert.equal(fullByNumber.transactions[0].maxFeePerGas, toHex(GAS * 2n));
    assert.equal(fullByNumber.transactions[0].maxPriorityFeePerGas, "0x0");
    assert.equal(fullByNumber.transactions[1].maxPriorityFeePerGas, toHex(TIP));
    assert.equal(fullByNumber.transactions[1].blockHash, block2.hash);
    assert.equal(fullByNumber.transactions[1].blockNumber, "0x2");
    assert.equal(fullByNumber.transactions[1].transactionIndex, "0x1");

    const byHashIndex0 = rpc(node, "eth_getTransactionByBlockHashAndIndex", [block2.hash, "0x0"]).result;
    const byHashIndex1 = rpc(node, "eth_getTransactionByBlockHashAndIndex", [block2.hash, "0x1"]).result;
    assert.deepEqual(byHashIndex0, fullByNumber.transactions[0]);
    assert.deepEqual(byHashIndex1, fullByNumber.transactions[1]);
    assert.deepEqual(rpc(node, "eth_getTransactionByBlockNumberAndIndex", ["0x2", "0x1"]).result, fullByNumber.transactions[1]);
    assert.deepEqual(rpc(node, "eth_getTransactionByBlockNumberAndIndex", ["latest", "0x0"]).result, fullByNumber.transactions[0]);
    assert.deepEqual(rpc(node, "eth_getTransactionByHash", [second1559]).result, fullByNumber.transactions[1]);

    // A missing block/hash or an index outside the block answers null, not an error.
    assert.equal(rpc(node, "eth_getBlockByHash", ["0x" + "ab".repeat(32), false]).result, null);
    assert.equal(rpc(node, "eth_getBlockByHash", ["0x" + "ab".repeat(32), true]).result, null);
    assert.equal(rpc(node, "eth_getTransactionByBlockHashAndIndex", ["0x" + "ab".repeat(32), "0x0"]).result, null);
    assert.equal(rpc(node, "eth_getTransactionByBlockHashAndIndex", [block2.hash, "0x2"]).result, null);
    assert.equal(rpc(node, "eth_getTransactionByBlockNumberAndIndex", ["0x2", "0x2"]).result, null);
    assert.equal(rpc(node, "eth_getTransactionByBlockNumberAndIndex", ["0x0", "0x0"]).result, null);
  });
});

test("feeHistory and maxPriorityFeePerGas are deterministic and follow the chain fee fields", async () => {
  const genesis = makeGenesis(true);
  await withNode(genesis, async (node) => {
    rpc(node, "eth_sendRawTransaction", [legacyRaw(0)]);
    await commitAssembled(node, genesis);
    rpc(node, "eth_sendRawTransaction", [raw1559({ nonce: 1, priorityFee: 0n })]);
    rpc(node, "eth_sendRawTransaction", [raw1559({ nonce: 2, priorityFee: TIP })]);
    await commitAssembled(node, genesis);

    const latest = rpc(node, "eth_feeHistory", ["0x2", "latest", [0, 50, 100]]).result;
    assert.equal(latest.oldestBlock, "0x1");
    assert.equal(latest.baseFeePerGas.length, 3);
    assert.equal(latest.gasUsedRatio.length, 2);
    assert.equal(latest.reward.length, 2);
    assert.equal(latest.baseFeePerGas[0], toHex(GAS));
    assert.equal(latest.baseFeePerGas[1], toHex(GAS));
    assert.equal(latest.gasUsedRatio[0], Number(INTRINSIC_GAS) / Number(TESTNET_GAS_POLICY.blockGasLimit));
    assert.equal(latest.gasUsedRatio[1], Number(INTRINSIC_GAS * 2n) / Number(TESTNET_GAS_POLICY.blockGasLimit));
    assert.deepEqual(latest.reward[0], ["0x0", "0x0", "0x0"]);
    assert.deepEqual(latest.reward[1], ["0x0", "0x0", toHex(TIP)]);
    for (const value of latest.baseFeePerGas) assert.match(value, /^0x[0-9a-f]+$/);
    assert.match(latest.baseFeePerGas[2], /^0x[0-9a-f]+$/);

    const again = rpc(node, "eth_feeHistory", ["0x2", "0x2", [0, 50, 100]]).result;
    assert.deepEqual(again, latest);
    const clamped = rpc(node, "eth_feeHistory", ["0x99", "earliest", []]).result;
    assert.equal(clamped.oldestBlock, "0x0");
    assert.equal(clamped.baseFeePerGas.length, 2);
    assert.deepEqual(clamped.reward, [[]]);
    const noReward = rpc(node, "eth_feeHistory", ["0x1", "latest"]).result;
    assert.equal(noReward.reward, undefined);

    assert.equal(rpc(node, "eth_maxPriorityFeePerGas", []).result, "0x0");
  });
});

test("bad read-API parameters fail closed with stable reason codes", async () => {
  const genesis = makeGenesis(true);
  await withNode(genesis, async (node) => {
    const goodHash = "0x" + "ab".repeat(32);
    const cases = [
      ["eth_getBlockByHash", ["0x1234", false], "BAD_BLOCK_HASH"],
      ["eth_getBlockByHash", [], "BAD_BLOCK_HASH"],
      ["eth_getBlockByHash", [goodHash, "yes"], "BAD_BLOCK_FULL"],
      ["eth_getBlockByNumber", ["latest", "yes"], "BAD_BLOCK_FULL"],
      ["eth_getBlockByNumber", ["finalized", false], "BAD_BLOCK_TAG"],
      ["eth_getBlockByNumber", ["0x99", false], "BLOCK_NOT_FOUND"],
      ["eth_getTransactionByBlockHashAndIndex", ["0x1234", "0x0"], "BAD_BLOCK_HASH"],
      ["eth_getTransactionByBlockHashAndIndex", [goodHash, "0xzz"], "INVALID_TX_INDEX"],
      ["eth_getTransactionByBlockHashAndIndex", [goodHash], "INVALID_TX_INDEX"],
      ["eth_getTransactionByBlockNumberAndIndex", ["0x99", "0x0"], "BLOCK_NOT_FOUND"],
      ["eth_getTransactionByBlockNumberAndIndex", ["latest", "-1"], "INVALID_TX_INDEX"],
      ["eth_feeHistory", ["2", "latest"], "BAD_FEE_HISTORY_COUNT"],
      ["eth_feeHistory", ["0x0", "latest"], "BAD_FEE_HISTORY_COUNT"],
      ["eth_feeHistory", ["0x" + (1025).toString(16), "latest"], "FEE_HISTORY_RANGE_TOO_LARGE"],
      ["eth_feeHistory", ["0x1", "0x99"], "BAD_FEE_HISTORY_BLOCK"],
      ["eth_feeHistory", ["0x1", "finalized"], "BAD_FEE_HISTORY_BLOCK"],
      ["eth_feeHistory", ["0x1", "latest", "bad"], "BAD_FEE_HISTORY_PERCENTILE"],
      ["eth_feeHistory", ["0x1", "latest", [-1]], "BAD_FEE_HISTORY_PERCENTILE"],
      ["eth_feeHistory", ["0x1", "latest", [50, 25]], "BAD_FEE_HISTORY_PERCENTILE"],
      ["eth_feeHistory", ["0x1", "latest", [101]], "BAD_FEE_HISTORY_PERCENTILE"],
      ["eth_maxPriorityFeePerGas", [1], "BAD_MAX_PRIORITY_PARAMS"],
      ["eth_getTransactionByHash", ["0x1234"], "BAD_TX_HASH"],
      ["eth_getTransactionReceipt", ["0x1234"], "BAD_TX_HASH"],
    ];
    for (const [method, params, reason] of cases) {
      const res = rpc(node, method, params);
      assert.equal(res.error?.code, RPC_ERRORS.INVALID_PARAMS, `${method} ${JSON.stringify(params)}`);
      assert.equal(res.error?.data?.reason, reason, `${method} ${JSON.stringify(params)}`);
    }
  });
});

test("all new read methods fail closed outside EVM-enabled chains", async () => {
  const genesis = makeGenesis(false);
  await withNode(genesis, async (node) => {
    const hash = "0x" + "ab".repeat(32);
    const calls = [
      ["eth_getBlockByHash", [hash, false]],
      ["eth_getBlockByNumber", ["latest", false]],
      ["eth_getTransactionByBlockHashAndIndex", [hash, "0x0"]],
      ["eth_getTransactionByBlockNumberAndIndex", ["latest", "0x0"]],
      ["eth_feeHistory", ["0x1", "latest"]],
      ["eth_maxPriorityFeePerGas", []],
    ];
    for (const [method, params] of calls) {
      const res = rpc(node, method, params);
      assert.equal(res.error?.code, RPC_ERRORS.EVM_DISABLED, method);
      assert.equal(res.error?.data?.reason, "EVM_DISABLED", method);
    }
  });
});
