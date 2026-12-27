// B36: chain-level EVM contract blocks, MPT state root, receipts with logs/bloom, resource limits, and transitions.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MerkleStateManager } from "@ethereumjs/statemanager";
import { Account, Address, hexToBytes, bytesToHex } from "@ethereumjs/util";
import { ChainNode } from "../node/node.js";
import { handleRpc } from "../node/jsonrpc.js";
import { generateValidatorKey, DEFAULT_STAKE } from "../node/tools.js";
import {
  applyBlock,
  attachStateRoot,
  buildBlock,
  createGenesisConfig,
  genesisBlock,
  genesisState,
  replayChain,
  voteMessage,
  withWork,
} from "../chain/core.js";
import { signText } from "../chain/crypto.js";
import { receiptsOfBlock, logsBloomOf, transactionHashOf } from "../chain/receipts.js";
import { EvmAccounts } from "../evm/state.js";
import { EvmError } from "../evm/errors.js";
import { signTransfer } from "../evm/tx.js";
import { applyEvmEntry } from "../evm/execute.js";
import { INTRINSIC_GAS } from "../evm/transfer.js";
import { BASE_PER_SNN, EVM_CHAIN_IDS, TESTNET_GAS_POLICY } from "../evm/params.js";

const KEY1 = new Uint8Array(32);
KEY1[31] = 1;
const SENDER = "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf";
const OTHER = "0x1111111111111111111111111111111111111111";
const EASY = "0000" + "f".repeat(60);
const TESTNET_ID = Number(EVM_CHAIN_IDS.testnet);
const GAS = TESTNET_GAS_POLICY.gasPriceBase;

const bytesHex = (bytes) => "0x" + Buffer.from(bytes).toString("hex");

function entryFrom(tx) {
  const entry = {
    nonce: tx.nonce.toString(),
    gasLimit: tx.gasLimit.toString(),
    to: tx.to === undefined ? null : tx.to.toString().toLowerCase(),
    value: tx.value.toString(),
    v: tx.v.toString(),
    r: tx.r.toString(),
    s: tx.s.toString(),
  };
  const data = bytesHex(tx.data);
  if (data !== "0x") entry.data = data;
  return entry;
}

const RUNTIME =
  "0x" +
  "600035" + "80600055" + "600052" + "60206000a0" + "00";

function initcodeFor(runtimeHex) {
  const runtime = runtimeHex.slice(2);
  const len = runtime.length / 2;
  return "0x60" + len.toString(16).padStart(2, "0") + "80" + "600b" + "6000" + "39" + "6000" + "f3" + runtime;
}

const rpc = (node, method, params) => handleRpc(node, { jsonrpc: "2.0", id: 1, method, params });

async function setupGenesis() {
  const keys = [];
  for (let i = 0; i < 4; i++) keys.push(await generateValidatorKey());
  const genesis = createGenesisConfig({
    chainId: "snn-b36-chain",
    timestamp: Date.now() - 60_000,
    allocations: [],
    validators: keys.map((k) => ({ publicKey: k.publicKey, stake: DEFAULT_STAKE })),
    maxShareBps: 4000,
    rules: "hybrid-v1",
    powTarget: EASY,
    stateRootV1: true,
    evmChainId: TESTNET_ID,
    evmAllocations: { [SENDER]: (100n * BASE_PER_SNN).toString() },
  });
  return { keys, genesis };
}

// Builds, mines, and certifies one EVM block on top of the node's current tip, then commits it.
async function commitEvmBlock(node, genesis, keys, evmTxs) {
  const raw = buildBlock({
    height: node.tip.height + 1,
    timestamp: node.tip.timestamp + 1000,
    prevHash: node.tip.hash,
    txs: [],
    evmTxs,
  });
  const rooted = await attachStateRoot(node.state, raw, node.tip, genesis, node.blocks);
  const block = withWork(rooted, genesis, node.tip, node.blocks);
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
  return { block: certified, state: next };
}

test("EvmAccounts MPT state root matches @ethereumjs MerkleStateManager for accounts, code, and storage", async () => {
  const a = "0x" + "11".repeat(20);
  const b = "0x" + "22".repeat(20);
  const c = "0x" + "33".repeat(20);
  const sm = new MerkleStateManager();
  await sm.putAccount(new Address(hexToBytes(a)), new Account(1n, 123456789n));
  await sm.putAccount(new Address(hexToBytes(b)), new Account(0n, 5n));
  await sm.putCode(new Address(hexToBytes(c)), hexToBytes("0x6001600055"));
  const slot = "0x" + "00".repeat(31) + "01";
  const value = "0x" + "00".repeat(31) + "2a";
  await sm.putStorage(new Address(hexToBytes(c)), hexToBytes(slot), hexToBytes(value));
  const state = new EvmAccounts();
  state.credit(a, 123456789n);
  state.setNonce(a, 1);
  state.credit(b, 5n);
  state.setCode(c, "0x6001600055");
  state.setStorage(c, slot, value);
  assert.equal(state.root(), bytesToHex(await sm.getStateRoot()));
  // deterministic: repeated calls and snapshot round-trip give the exact same root
  assert.equal(state.root(), state.root());
  assert.equal(EvmAccounts.fromSnapshot(state.toJSON()).root(), state.root());
});

test("contract deploy and call through certified blocks produce deterministic receipts and state roots", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-b36-"));
  try {
    const { keys, genesis } = await setupGenesis();
    const node = new ChainNode({ dataDir: dir, genesis });
    await node.init();
    const initial = node.state.evm.get(SENDER).balance;

    const deployEntry = entryFrom(signTransfer({
      privateKey: KEY1, nonce: 0, gasLimit: 500_000n, to: null, value: 0n,
      data: initcodeFor(RUNTIME), chainId: EVM_CHAIN_IDS.testnet,
    }));
    const first = await commitEvmBlock(node, genesis, keys, [deployEntry]);
    const contract = first.state.evmExecutionResults[0].contractAddress;
    assert.ok(contract);
    assert.equal(first.state.evm.codeOf(contract), RUNTIME);
    assert.equal(await replayChain(node.blocks, genesis).then((s) => s.evm.root()), first.state.evm.root());

    const deployHash = transactionHashOf(deployEntry);
    const deployReceipt = rpc(node, "eth_getTransactionReceipt", [deployHash]).result;
    assert.equal(deployReceipt.status, "0x1");
    assert.equal(deployReceipt.contractAddress, contract);
    assert.equal(deployReceipt.gasUsed, "0x" + first.state.evmExecutionResults[0].gasUsed.toString(16));
    assert.ok(BigInt(deployReceipt.gasUsed) > INTRINSIC_GAS);
    assert.deepEqual(deployReceipt.logs, []);
    assert.equal(deployReceipt.logsBloom, "0x" + "00".repeat(256));

    const callData = "0x" + "00".repeat(31) + "07";
    const callEntry = entryFrom(signTransfer({
      privateKey: KEY1, nonce: 1, gasLimit: 200_000n, to: contract, value: 0n,
      data: callData, chainId: EVM_CHAIN_IDS.testnet,
    }));
    const second = await commitEvmBlock(node, genesis, keys, [callEntry]);
    assert.equal(second.state.evm.getStorage(contract, "0x00"), "0x" + "00".repeat(31) + "07");

    const callHash = transactionHashOf(callEntry);
    const callReceipt = rpc(node, "eth_getTransactionReceipt", [callHash]).result;
    assert.equal(callReceipt.status, "0x1");
    assert.equal(callReceipt.to, contract);
    assert.equal(callReceipt.gasUsed, "0x" + second.state.evmExecutionResults[0].gasUsed.toString(16));
    assert.equal(callReceipt.logs.length, 1);
    assert.equal(callReceipt.logs[0].address, contract);
    assert.equal(callReceipt.logs[0].data, callData);
    assert.equal(callReceipt.logs[0].transactionHash, callHash);
    assert.equal(callReceipt.logs[0].logIndex, "0x0");
    assert.equal(callReceipt.logs[0].removed, false);
    assert.equal(callReceipt.logsBloom, logsBloomOf(callReceipt.logs));
    assert.notEqual(callReceipt.logsBloom, "0x" + "00".repeat(256));
    // block header gasUsed sums the real receipts and is deterministic
    const header = rpc(node, "eth_getBlockByNumber", ["0x2", false]).result;
    assert.equal(header.gasUsed, callReceipt.cumulativeGasUsed);
    assert.equal(header.stateRoot, "0x" + second.block.stateRoot.replace(/^0x/, ""));

    // state transition totals: value minus fees is exact, receipts agree with results
    const fees = first.state.evmExecutionResults[0].fee + second.state.evmExecutionResults[0].fee;
    assert.equal(initial - node.state.evm.get(SENDER).balance, fees);
    assert.equal(
      BigInt(deployReceipt.gasUsed) * GAS + BigInt(callReceipt.gasUsed) * GAS,
      fees,
    );
    assert.equal(node.state.evm.get(SENDER).nonce, 2);

    // receipt derivation is pure and deterministic for the same block/results
    const results = second.state.evmExecutionResults;
    assert.deepEqual(receiptsOfBlock(second.block, results), receiptsOfBlock(second.block, results));

    // restart: stored chain replays to the same state root and the same contract receipt
    const rootBefore = node.state.evm.root();
    await node.close();
    const again = new ChainNode({ dataDir: dir, genesis });
    await again.init();
    try {
      assert.equal(again.state.evm.root(), rootBefore);
      const replayed = rpc(again, "eth_getTransactionReceipt", [callHash]).result;
      assert.deepEqual(replayed, callReceipt);
    } finally {
      await again.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed block is rejected as a whole and leaves the committed tip and state unchanged", async () => {
  const { keys, genesis } = await setupGenesis();
  const dir = mkdtempSync(join(tmpdir(), "snn-b36-fail-"));
  try {
    const node = new ChainNode({ dataDir: dir, genesis });
    await node.init();
    const beforeRoot = node.state.evm.root();
    const beforeTip = node.tip;
    // Valid signature but future nonce: the block must be refused without changing state.
    const bad = entryFrom(signTransfer({
      privateKey: KEY1, nonce: 9, gasLimit: INTRINSIC_GAS, to: OTHER, value: BASE_PER_SNN,
      chainId: EVM_CHAIN_IDS.testnet,
    }));
    const raw = buildBlock({
      height: 1,
      timestamp: node.tip.timestamp + 1000,
      prevHash: node.tip.hash,
      txs: [],
      evmTxs: [bad],
    });
    const block = withWork(raw, genesis, node.tip, node.blocks);
    await assert.rejects(applyBlock(node.state, block, node.tip, genesis, node.blocks), (err) => err.code === "BAD_EVM_TX");
    assert.equal(node.state.evm.root(), beforeRoot);
    assert.equal(node.tip.hash, beforeTip.hash);
    assert.equal(node.state.evm.get(OTHER).balance, 0n);
    await node.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resource limits: per-tx cap, per-block cap, and recursive call depth stay bounded", async () => {
  // per-transaction cap: gasLimit above maxGasLimitPerTx fails with a printed code before execution
  const a = EvmAccounts.fromAllocations({ [SENDER]: (100n * BASE_PER_SNN).toString() });
  const base = entryFrom(signTransfer({
    privateKey: KEY1, nonce: 0, gasLimit: TESTNET_GAS_POLICY.maxGasLimitPerTx, to: OTHER, value: 0n,
    chainId: EVM_CHAIN_IDS.testnet,
  }));
  const before = a.root();
  await assert.rejects(
    applyEvmEntry(a, { ...base, gasLimit: (TESTNET_GAS_POLICY.maxGasLimitPerTx + 1n).toString() }, EVM_CHAIN_IDS.testnet),
    (err) => err instanceof EvmError && err.code === "GAS_LIMIT_TOO_HIGH",
  );
  assert.equal(a.root(), before);

  // per-block cap: 11 transactions x 3,000,000 gas > 30,000,000 block cap
  const { genesis } = await setupGenesis();
  const entries = [];
  for (let nonce = 0; nonce < 11; nonce++) {
    entries.push(entryFrom(signTransfer({
      privateKey: KEY1, nonce, gasLimit: TESTNET_GAS_POLICY.maxGasLimitPerTx, to: OTHER, value: 0n,
      chainId: EVM_CHAIN_IDS.testnet,
    })));
  }
  const gb = genesisBlock(genesis);
  const state0 = genesisState(genesis);
  const capped = buildBlock({ height: 1, timestamp: genesis.timestamp + 1000, prevHash: gb.hash, txs: [], evmTxs: entries });
  const minedCapped = withWork(capped, genesis, gb, [gb]);
  await assert.rejects(
    applyBlock(state0, minedCapped, gb, genesis, [gb]),
    (err) => err.code === "BAD_EVM_TX" && /gas/i.test(err.message),
  );
  assert.equal(state0.evm.get(SENDER).nonce, 0);

  // bounded call depth: a contract that recursively calls itself finishes within its gas cap
  const recursive = "0x" + "6000600060006000600030" + "5a" + "f1" + "50" + "00";
  const accounts = EvmAccounts.fromAllocations({ [SENDER]: (100n * BASE_PER_SNN).toString() });
  const initcode = initcodeFor(recursive);
  const deployTx = signTransfer({ privateKey: KEY1, nonce: 0, gasLimit: 500_000n, to: null, value: 0n, data: initcode, chainId: EVM_CHAIN_IDS.testnet });
  const deployed = await applyEvmEntry(accounts, entryFrom(deployTx), EVM_CHAIN_IDS.testnet);
  assert.equal(deployed.status, 1);
  const callTx = signTransfer({ privateKey: KEY1, nonce: 1, gasLimit: TESTNET_GAS_POLICY.maxGasLimitPerTx, to: deployed.contractAddress, value: 0n, chainId: EVM_CHAIN_IDS.testnet });
  const result = await applyEvmEntry(accounts, entryFrom(callTx), EVM_CHAIN_IDS.testnet);
  assert.ok(result.gasUsed <= TESTNET_GAS_POLICY.maxGasLimitPerTx);
  assert.equal(result.status === 0 || result.status === 1, true);
  assert.equal(accounts.get(deployed.contractAddress).balance, 0n);
  assert.equal(accounts.get(SENDER).nonce, 2);
});
