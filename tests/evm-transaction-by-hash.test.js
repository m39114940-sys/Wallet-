// eth_getTransactionByHash: a wallet can follow its own transaction from the mempool to the block.
// The committed object is derived from the certified block, exactly like the receipt for the same hash.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLegacyTx } from "@ethereumjs/tx";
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
const KEY1_ADDRESS = "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf";
const RECIPIENT = "0x1111111111111111111111111111111111111111";

function entryFor(nonce) {
  const tx = signTransfer({ privateKey: KEY1, nonce, gasLimit: INTRINSIC_GAS, to: RECIPIENT, value: BASE_PER_SNN });
  return {
    nonce: tx.nonce.toString(),
    gasLimit: tx.gasLimit.toString(),
    to: tx.to.toString().toLowerCase(),
    value: tx.value.toString(),
    v: tx.v.toString(),
    r: tx.r.toString(),
    s: tx.s.toString(),
  };
}

function rawOf(entry) {
  const tx = createLegacyTx(
    {
      nonce: BigInt(entry.nonce),
      gasPrice: TESTNET_GAS_POLICY.gasPriceBase,
      gasLimit: BigInt(entry.gasLimit),
      to: Uint8Array.from(Buffer.from(entry.to.slice(2), "hex")),
      value: BigInt(entry.value),
      data: new Uint8Array(0),
      v: BigInt(entry.v),
      r: BigInt(entry.r),
      s: BigInt(entry.s),
    },
    { common: createTestnetCommon() },
  );
  return "0x" + Buffer.from(tx.serialize()).toString("hex");
}

async function makeGenesis(stateRoot = true, keysOut = null) {
  const keys = [];
  for (let i = 0; i < 4; i++) keys.push(await generateValidatorKey());
  if (keysOut !== null) keysOut.keys = keys;
  return createGenesisConfig({
    chainId: "snn-tx-by-hash",
    timestamp: Date.now() - 60_000,
    allocations: [],
    validators: keys.map((k) => ({ publicKey: k.publicKey, stake: DEFAULT_STAKE })),
    maxShareBps: 4000,
    rules: "hybrid-v1",
    powTarget: "0000" + "f".repeat(60),
    ...(stateRoot
      ? { stateRootV1: true, evmChainId: Number(EVM_CHAIN_IDS.testnet), evmAllocations: { [KEY1_ADDRESS]: (10n * BASE_PER_SNN).toString() } }
      : {}),
  });
}

const rpc = (node, method, params) => handleRpc(node, { jsonrpc: "2.0", id: 1, method, params });

// Sends one raw transfer, mines and commits its block, and returns the hash the node reported.
async function sendAndCommit(node, genesis, entry, keys) {
  const sent = rpc(node, "eth_sendRawTransaction", [rawOf(entry)]);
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
  return sent.result;
}

async function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "snn-tx-by-hash-"));
  try {
    await fn(dir);
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

test("a pending transfer answers with its hash and null mined fields", async () => {
  await withDir(async (dir) => {
    const node = new ChainNode({ dataDir: dir, genesis: await makeGenesis() });
    await node.init();
    const sent = rpc(node, "eth_sendRawTransaction", [rawOf(entryFor(0))]);
    assert.equal(sent.error, undefined);
    const tx = rpc(node, "eth_getTransactionByHash", [sent.result]).result;
    assert.equal(tx.hash, sent.result);
    assert.equal(tx.blockHash, null);
    assert.equal(tx.blockNumber, null);
    assert.equal(tx.transactionIndex, null);
    assert.equal(tx.from, KEY1_ADDRESS);
    assert.equal(tx.to, RECIPIENT);
    assert.equal(tx.nonce, "0x0");
    assert.equal(tx.value, "0x" + BASE_PER_SNN.toString(16));
    assert.equal(tx.gas, "0x" + INTRINSIC_GAS.toString(16));
    assert.equal(tx.gasPrice, "0x" + TESTNET_GAS_POLICY.gasPriceBase.toString(16));
    assert.equal(tx.input, "0x");
    assert.equal(tx.type, "0x0");
  });
});

test("a committed transfer answers with the block fields the receipt reports", async () => {
  await withDir(async (dir) => {
    const keysOut = {};
    const genesis = await makeGenesis(true, keysOut);
    const node = new ChainNode({ dataDir: dir, genesis });
    await node.init();
    const hash = await sendAndCommit(node, genesis, entryFor(0), keysOut.keys);

    const tx = rpc(node, "eth_getTransactionByHash", [hash]).result;
    const receipt = rpc(node, "eth_getTransactionReceipt", [hash]).result;
    assert.equal(tx.hash, hash);
    assert.equal(tx.blockHash, receipt.blockHash);
    assert.equal(tx.blockNumber, receipt.blockNumber);
    assert.equal(tx.transactionIndex, receipt.transactionIndex);
    assert.equal(tx.from, receipt.from);
    assert.equal(tx.to, receipt.to);
    assert.equal(tx.gas, receipt.gasUsed);
    assert.equal(tx.gasPrice, receipt.effectiveGasPrice);
    assert.equal(tx.blockNumber, "0x1");
    assert.equal(tx.transactionIndex, "0x0");
    // The same hash must not be reported as pending once it is committed.
    assert.equal(rpc(node, "eth_getTransactionByHash", [hash]).result.blockHash, "0x" + node.tip.hash);
  });
});

test("an unknown hash answers null, not an error", async () => {
  await withDir(async (dir) => {
    const node = new ChainNode({ dataDir: dir, genesis: await makeGenesis() });
    await node.init();
    assert.equal(rpc(node, "eth_getTransactionByHash", ["0x" + "ab".repeat(32)]).result, null);
  });
});

test("a malformed hash is refused as invalid params", async () => {
  await withDir(async (dir) => {
    const node = new ChainNode({ dataDir: dir, genesis: await makeGenesis() });
    await node.init();
    assert.equal(rpc(node, "eth_getTransactionByHash", ["0x1234"]).error.code, RPC_ERRORS.INVALID_PARAMS);
    assert.equal(rpc(node, "eth_getTransactionByHash", []).error.code, RPC_ERRORS.INVALID_PARAMS);
  });
});

test("the method is refused on a chain without stateRootV1", async () => {
  await withDir(async (dir) => {
    const node = new ChainNode({ dataDir: dir, genesis: await makeGenesis(false) });
    await node.init();
    assert.equal(rpc(node, "eth_getTransactionByHash", ["0x" + "ab".repeat(32)]).error.code, RPC_ERRORS.EVM_DISABLED);
  });
});

test("two transfers in one block get consecutive indexes", async () => {
  await withDir(async (dir) => {
    const keysOut = {};
    const genesis = await makeGenesis(true, keysOut);
    const node = new ChainNode({ dataDir: dir, genesis });
    await node.init();
    const first = rpc(node, "eth_sendRawTransaction", [rawOf(entryFor(0))]).result;
    const second = rpc(node, "eth_sendRawTransaction", [rawOf(entryFor(1))]).result;
    const block = await node.assemble([]);
    const next = await applyBlock(node.state, block, node.tip, genesis, node.blocks);
    const signatures = [];
    for (let i = 0; i < 3; i++) {
      signatures.push({
        validator: keysOut.keys[i].publicKey,
        signature: await signText(keysOut.keys[i].privateKeyDer, voteMessage(genesis.chainId, "precommit", block.height, 0, block.hash)),
      });
    }
    await node.commitBlock({ ...block, certificate: { round: 0, signatures } }, next);
    assert.equal(rpc(node, "eth_getTransactionByHash", [first]).result.transactionIndex, "0x0");
    assert.equal(rpc(node, "eth_getTransactionByHash", [second]).result.transactionIndex, "0x1");
  });
});

test("a restarted node answers the same transaction from its stored chain", async () => {
  await withDir(async (dir) => {
    const keysOut = {};
    const genesis = await makeGenesis(true, keysOut);
    const first = new ChainNode({ dataDir: dir, genesis });
    await first.init();
    const hash = await sendAndCommit(first, genesis, entryFor(0), keysOut.keys);
    await first.close();
    const again = new ChainNode({ dataDir: dir, genesis });
    await again.init();
    try {
      const tx = rpc(again, "eth_getTransactionByHash", [hash]).result;
      assert.equal(tx.hash, hash);
      assert.equal(tx.blockNumber, "0x1");
      assert.equal(tx.from, KEY1_ADDRESS);
    } finally {
      await again.close();
    }
  });
});
