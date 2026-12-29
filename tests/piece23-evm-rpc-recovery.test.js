// Piece 23: close the EVM RPC/mempool gaps and test recovery, determinism and separation.
// Contract deploy/call/revert/out-of-gas/CREATE2, typed contract tx, eth_call/estimate/getCode/getLogs,
// derived header logsBloom/receiptsRoot, cross-node determinism, restart/reorg, and fail-closed domains.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFeeMarket1559Tx } from "@ethereumjs/tx";
import { RLP } from "@ethereumjs/rlp";
import { MerklePatriciaTrie } from "@ethereumjs/mpt";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { ChainNode } from "../node/node.js";
import { handleRpc, RPC_ERRORS } from "../node/jsonrpc.js";
import { generateValidatorKey, DEFAULT_STAKE } from "../node/tools.js";
import {
  applyBlock,
  applyCommitted,
  attachStateRoot,
  buildBlock,
  createGenesisConfig,
  genesisBlock,
  genesisState,
  validateGenesis,
  voteMessage,
  withWork,
} from "../chain/core.js";
import { signText } from "../chain/crypto.js";
import { receiptsOfBlock, receiptsRootOf, logsBloomOfReceipts } from "../chain/receipts.js";
import { EvmAccounts } from "../evm/state.js";
import { EvmError } from "../evm/errors.js";
import { signTransfer } from "../evm/tx.js";
import { applyEvmEntry } from "../evm/execute.js";
import { createTestnetCommon } from "../evm/engine.js";
import { isEvmAddress, evmLedgerKey } from "../evm/accounts.js";
import { isValidAddress, Ledger, LedgerError } from "../js/ledger.js";
import { BASE_PER_SNN, EVM_CHAIN_IDS, TESTNET_GAS_POLICY } from "../evm/params.js";
import { INTRINSIC_GAS } from "../evm/transfer.js";

const KEY1 = new Uint8Array(32);
KEY1[31] = 1;
const SENDER = "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf";
const OTHER = "0x1111111111111111111111111111111111111111";
const EASY = "0000" + "f".repeat(60);
const TESTNET_ID = Number(EVM_CHAIN_IDS.testnet);
const GAS = TESTNET_GAS_POLICY.gasPriceBase;
const TOPIC = "0x" + "ab".repeat(32);
const WORD_7 = "0x" + "00".repeat(31) + "07";
const WORD_9 = "0x" + "00".repeat(31) + "09";
const ZERO_WORD = "0x" + "00".repeat(32);
const MAX_GAS = TESTNET_GAS_POLICY.maxGasLimitPerTx;

// Runtime: calldata word -> slot 0; emit LOG1(topic TOPIC, data word); return the word.
const RUNTIME =
  "0x" +
  "600035" + // PUSH1 0 CALLDATALOAD
  "80600055" + // DUP1 PUSH1 0 SSTORE
  "600052" + // PUSH1 0 MSTORE
  "7f" + TOPIC.slice(2) + // PUSH32 TOPIC
  "60206000a1" + // PUSH1 32 PUSH1 0 LOG1
  "60206000f3"; // PUSH1 32 PUSH1 0 RETURN
const REVERT_RUNTIME = "0x600160005560006000fd"; // SSTORE(0,1); REVERT(0,0)

const bytesHex = (bytes) => "0x" + Buffer.from(bytes).toString("hex");

function initcodeFor(runtimeHex) {
  const runtime = runtimeHex.slice(2);
  const len = runtime.length / 2;
  assert.ok(len > 0 && len <= 255);
  return "0x60" + len.toString(16).padStart(2, "0") + "80" + "600b" + "6000" + "39" + "6000" + "f3" + runtime;
}

const keys = [];
for (let i = 0; i < 4; i++) keys.push(await generateValidatorKey());

function makeGenesis(extra = {}) {
  return createGenesisConfig({
    chainId: "snn-piece23-evm",
    timestamp: Date.now() - 60_000,
    allocations: [],
    validators: keys.map((k) => ({ publicKey: k.publicKey, stake: DEFAULT_STAKE })),
    maxShareBps: 4000,
    rules: "hybrid-v1",
    powTarget: EASY,
    stateRootV1: true,
    evmChainId: TESTNET_ID,
    evmAllocations: { [SENDER]: (100n * BASE_PER_SNN).toString() },
    ...extra,
  });
}

const rpc = (node, method, params) => handleRpc(node, { jsonrpc: "2.0", id: 1, method, params });

function rawTx({ nonce, to, value = 0n, data = "0x", gasLimit = 600_000n }) {
  const tx = signTransfer({
    privateKey: KEY1,
    nonce,
    gasLimit,
    to,
    value,
    data,
    chainId: EVM_CHAIN_IDS.testnet,
  });
  return bytesHex(tx.serialize());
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
  const dir = mkdtempSync(join(tmpdir(), "snn-piece23-"));
  const node = new ChainNode({ dataDir: dir, genesis });
  await node.init();
  try {
    await fn(node, dir);
  } finally {
    try { await node.close(); } catch {}
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

test("RPC deploy and call: code, storage, logs, receipt, logsBloom, receiptsRoot, eth_getLogs, eth_call and estimate", async () => {
  const genesis = makeGenesis();
  await withNode(genesis, async (node) => {
    const initial = node.state.evm.get(SENDER).balance;
    const deployRaw = rawTx({ nonce: 0, to: null, data: initcodeFor(RUNTIME) });
    const deployHash = await rpc(node, "eth_sendRawTransaction", [deployRaw]);
    assert.equal(deployHash.error, undefined);
    assert.equal(node.evmMempool.size, 1);
    const deployBlock = await commitAssembled(node, genesis);
    const deployReceipt = await rpc(node, "eth_getTransactionReceipt", [deployHash.result]);
    assert.equal(deployReceipt.result.status, "0x1");
    const contract = deployReceipt.result.contractAddress;
    assert.match(contract, /^0x[0-9a-f]{40}$/);
    assert.deepEqual(deployReceipt.result.logs, []);
    assert.equal(deployReceipt.result.logsBloom, ZERO_WORD + "00".repeat(224));

    assert.equal((await rpc(node, "eth_getCode", [contract, "latest"])).result, RUNTIME);
    assert.equal((await rpc(node, "eth_getCode", [contract, "pending"])).result, RUNTIME);
    assert.equal((await rpc(node, "eth_getCode", [OTHER, "latest"])).result, "0x");

    // Read-only eth_call returns the contract's return data and changes nothing.
    const beforeRoot = node.state.evm.root();
    const beforeNonce = node.state.evm.get(SENDER).nonce;
    const simulated = await rpc(node, "eth_call", [{ from: SENDER, to: contract, data: WORD_7 }, "latest"]);
    assert.equal(simulated.result, WORD_7);
    assert.equal(node.state.evm.root(), beforeRoot);
    assert.equal(node.state.evm.get(SENDER).nonce, beforeNonce);
    assert.equal(node.state.evm.getStorage(contract, "0x00"), ZERO_WORD);

    // Creation simulation returns the runtime code.
    const createSim = await rpc(node, "eth_call", [{ from: SENDER, data: initcodeFor(RUNTIME) }, "latest"]);
    assert.equal(createSim.result, RUNTIME);

    const estimateA = await rpc(node, "eth_estimateGas", [{ from: SENDER, to: contract, data: WORD_7 }]);
    const estimateB = await rpc(node, "eth_estimateGas", [{ from: SENDER, to: contract, data: WORD_7 }]);
    assert.equal(estimateA.error, undefined);
    assert.equal(estimateA.result, estimateB.result);
    assert.ok(BigInt(estimateA.result) > INTRINSIC_GAS);
    assert.ok(BigInt(estimateA.result) <= MAX_GAS);
    const createEstimate = await rpc(node, "eth_estimateGas", [{ from: SENDER, data: initcodeFor(RUNTIME) }]);
    assert.ok(BigInt(createEstimate.result) > 53_000n);

    // Send the call through the RPC/mempool path and commit it.
    const callHash = await rpc(node, "eth_sendRawTransaction", [rawTx({ nonce: 1, to: contract, data: WORD_7, gasLimit: 300_000n })]);
    assert.equal(callHash.error, undefined);
    const callBlock = await commitAssembled(node, genesis);
    const callReceipt = (await rpc(node, "eth_getTransactionReceipt", [callHash.result])).result;
    assert.equal(callReceipt.status, "0x1");
    assert.equal(callReceipt.to, contract);
    assert.equal(callReceipt.logs.length, 1);
    assert.equal(callReceipt.logs[0].address, contract);
    assert.deepEqual(callReceipt.logs[0].topics, [TOPIC]);
    assert.equal(callReceipt.logs[0].data, WORD_7);
    assert.equal(callReceipt.logs[0].transactionHash, callHash.result);
    assert.equal(callReceipt.logsBloom, logsBloomOfReceipts([callReceipt]));
    assert.notEqual(callReceipt.logsBloom, "0x" + "00".repeat(256));
    assert.equal(node.state.evm.getStorage(contract, "0x00"), WORD_7);
    assert.equal(node.state.evm.get(SENDER).nonce, 2);

    // Header fields are derived from the real receipts, not zero.
    const header = (await rpc(node, "eth_getBlockByNumber", ["0x2", false])).result;
    assert.equal(header.logsBloom, callReceipt.logsBloom);
    assert.equal(header.receiptsRoot, receiptsRootOf([callReceipt]));
    assert.notEqual(header.receiptsRoot, "0x" + "00".repeat(32));
    assert.equal(header.gasUsed, callReceipt.gasUsed);
    assert.ok(header.transactions.includes(callHash.result));
    assert.equal(deployBlock.height, 1);
    assert.equal(callBlock.height, 2);

    // Receipts and fees stay exact.
    const fees = initial - node.state.evm.get(SENDER).balance;
    const expectedFees = (BigInt(deployReceipt.result.gasUsed) + BigInt(callReceipt.gasUsed)) * GAS;
    assert.equal(fees, expectedFees);

    // eth_getLogs filters from derived receipts.
    const byAddress = await rpc(node, "eth_getLogs", [{ fromBlock: "0x2", toBlock: "0x2", address: contract }]);
    assert.equal(byAddress.error, undefined);
    assert.equal(byAddress.result.length, 1);
    assert.equal(byAddress.result[0].data, WORD_7);
    assert.equal((await rpc(node, "eth_getLogs", [{ address: OTHER }])).result.length, 0);
    assert.equal((await rpc(node, "eth_getLogs", [{ topics: [TOPIC] }])).result.length, 1);
    assert.equal((await rpc(node, "eth_getLogs", [{ topics: [[TOPIC]] }])).result.length, 1);
    assert.equal((await rpc(node, "eth_getLogs", [{ topics: ["0x" + "cd".repeat(32)] }])).result.length, 0);
    assert.equal((await rpc(node, "eth_getLogs", [{ fromBlock: "0x1", toBlock: "0x1" }])).result.length, 0);
    const badTopic = await rpc(node, "eth_getLogs", [{ topics: [123] }]);
    assert.equal(badTopic.error.code, RPC_ERRORS.INVALID_PARAMS);
    assert.equal(badTopic.error.data.reason, "BAD_FILTER_TOPIC");
    const badField = await rpc(node, "eth_getLogs", [{ blockHash: "0x" + "11".repeat(32) }]);
    assert.equal(badField.error.code, RPC_ERRORS.INVALID_PARAMS);
    assert.equal(badField.error.data.reason, "BAD_FILTER_FIELD");
  });
});

test("receiptsRootOf matches an independent Ethereum MPT over typed and legacy receipt encodings", async () => {
  const receipts = [
    {
      status: "0x1",
      cumulativeGasUsed: "0x5208",
      logsBloom: logsBloomOfReceipts([{ logsBloom: "0x" + "01".repeat(256) }]),
      logs: [{ address: OTHER, topics: [TOPIC], data: "0x1234" }],
      type: "0x0",
    },
    {
      status: "0x0",
      cumulativeGasUsed: "0xc350",
      logsBloom: "0x" + "00".repeat(256),
      logs: [],
      type: "0x2",
    },
  ];
  const intToBytes = (value) => {
    if (value === 0n) return new Uint8Array(0);
    let hex = value.toString(16);
    if (hex.length % 2 !== 0) hex = "0" + hex;
    return Uint8Array.from(Buffer.from(hex, "hex"));
  };
  const bytes = (hex) => Uint8Array.from(Buffer.from(hex.slice(2), "hex"));
  const trie = new MerklePatriciaTrie({ useKeyHashing: false });
  for (let i = 0; i < receipts.length; i++) {
    const receipt = receipts[i];
    const logs = receipt.logs.map((log) => [bytes(log.address), log.topics.map(bytes), bytes(log.data)]);
    const encoded = RLP.encode([
      intToBytes(receipt.status === "0x1" ? 1n : 0n),
      intToBytes(BigInt(receipt.cumulativeGasUsed)),
      bytes(receipt.logsBloom),
      logs,
    ]);
    const type = Number(BigInt(receipt.type));
    const value = type === 0 ? encoded : Uint8Array.from([type, ...encoded]);
    await trie.put(RLP.encode(intToBytes(BigInt(i))), value);
  }
  assert.equal(receiptsRootOf(receipts), bytesHex(await trie.root()));
});

test("revert and out-of-gas travel through RPC with clean state, fees and nonce rules", async () => {
  const genesis = makeGenesis();
  await withNode(genesis, async (node) => {
    const revertHash = await rpc(node, "eth_sendRawTransaction", [rawTx({ nonce: 0, to: null, data: initcodeFor(REVERT_RUNTIME) })]);
    assert.equal(revertHash.error, undefined);
    await commitAssembled(node, genesis);
    const revertContract = (await rpc(node, "eth_getTransactionReceipt", [revertHash.result])).result.contractAddress;

    const callRevert = await rpc(node, "eth_sendRawTransaction", [rawTx({ nonce: 1, to: revertContract, gasLimit: 120_000n })]);
    assert.equal(callRevert.error, undefined);
    await commitAssembled(node, genesis);
    const revertReceipt = (await rpc(node, "eth_getTransactionReceipt", [callRevert.result])).result;
    assert.equal(revertReceipt.status, "0x0");
    assert.equal(revertReceipt.logs.length, 0);
    assert.equal(node.state.evm.getStorage(revertContract, "0x00"), ZERO_WORD);
    assert.equal(node.state.evm.get(SENDER).nonce, 2);
    assert.ok(BigInt(revertReceipt.gasUsed) > INTRINSIC_GAS);
    assert.ok(BigInt(revertReceipt.gasUsed) < 120_000n);

    // eth_call reports a revert and leaves state untouched.
    const beforeRoot = node.state.evm.root();
    const simRevert = await rpc(node, "eth_call", [{ from: SENDER, to: revertContract }]);
    assert.equal(simRevert.error.code, RPC_ERRORS.TX_REJECTED);
    assert.equal(simRevert.error.data.reason, "EVM_REVERT");
    assert.equal(node.state.evm.root(), beforeRoot);

    // Deploy the store/log runtime, then send a call with only 5 gas left after intrinsic gas.
    const storeHash = await rpc(node, "eth_sendRawTransaction", [rawTx({ nonce: 2, to: null, data: initcodeFor(RUNTIME) })]);
    await commitAssembled(node, genesis);
    const store = (await rpc(node, "eth_getTransactionReceipt", [storeHash.result])).result.contractAddress;
    const intrinsic = INTRINSIC_GAS + 31n * 4n + 16n; // 32-byte word with one non-zero byte
    const oogRaw = rawTx({ nonce: 3, to: store, data: WORD_7, gasLimit: intrinsic + 5n });
    const oogHash = await rpc(node, "eth_sendRawTransaction", [oogRaw]);
    assert.equal(oogHash.error, undefined);
    await commitAssembled(node, genesis);
    const oogReceipt = (await rpc(node, "eth_getTransactionReceipt", [oogHash.result])).result;
    assert.equal(oogReceipt.status, "0x0");
    assert.equal(oogReceipt.logs.length, 0);
    assert.equal(oogReceipt.gasUsed, "0x" + (intrinsic + 5n).toString(16));
    assert.equal(node.state.evm.getStorage(store, "0x00"), ZERO_WORD);
    assert.equal(node.state.evm.get(SENDER).nonce, 4);

    const simOog = await rpc(node, "eth_call", [{ from: SENDER, to: store, data: WORD_7, gas: "0x" + (intrinsic + 5n).toString(16) }]);
    assert.equal(simOog.error.code, RPC_ERRORS.TX_REJECTED);
    assert.equal(simOog.error.data.reason, "EVM_OUT_OF_GAS");
  });
});

test("typed EIP-1559 creation and call are accepted by RPC and receipts keep type 0x2", async () => {
  const genesis = makeGenesis();
  await withNode(genesis, async (node) => {
    const common = createTestnetCommon(EVM_CHAIN_IDS.testnet);
    const createTx = createFeeMarket1559Tx(
      {
        chainId: BigInt(TESTNET_ID),
        nonce: 0n,
        maxFeePerGas: GAS,
        maxPriorityFeePerGas: 0n,
        gasLimit: 600_000n,
        to: undefined,
        value: 0n,
        data: Uint8Array.from(Buffer.from(initcodeFor(RUNTIME).slice(2), "hex")),
      },
      { common },
    ).sign(KEY1);
    const createRaw = bytesHex(createTx.serialize());
    const createHash = await rpc(node, "eth_sendRawTransaction", [createRaw]);
    assert.equal(createHash.error, undefined);
    assert.equal(createHash.result, bytesHex(keccak_256(Uint8Array.from(Buffer.from(createRaw.slice(2), "hex")))));
    await commitAssembled(node, genesis);
    const createReceipt = (await rpc(node, "eth_getTransactionReceipt", [createHash.result])).result;
    assert.equal(createReceipt.type, "0x2");
    assert.equal(createReceipt.status, "0x1");
    const contract = createReceipt.contractAddress;
    assert.ok(contract);
    assert.equal((await rpc(node, "eth_getCode", [contract, "latest"])).result, RUNTIME);

    const callTx = createFeeMarket1559Tx(
      {
        chainId: BigInt(TESTNET_ID),
        nonce: 1n,
        maxFeePerGas: GAS,
        maxPriorityFeePerGas: 0n,
        gasLimit: 300_000n,
        to: Uint8Array.from(Buffer.from(contract.slice(2), "hex")),
        value: 0n,
        data: Uint8Array.from(Buffer.from(WORD_7.slice(2), "hex")),
      },
      { common },
    ).sign(KEY1);
    const callRaw = bytesHex(callTx.serialize());
    const callHash = await rpc(node, "eth_sendRawTransaction", [callRaw]);
    assert.equal(callHash.error, undefined);
    await commitAssembled(node, genesis);
    const callReceipt = (await rpc(node, "eth_getTransactionReceipt", [callHash.result])).result;
    assert.equal(callReceipt.type, "0x2");
    assert.equal(callReceipt.status, "0x1");
    assert.equal(callReceipt.logs.length, 1);
    assert.equal(node.state.evm.getStorage(contract, "0x00"), WORD_7);
  });
});

test("CREATE2 deploys a deterministic address on Shanghai", async () => {
  const childInit = "6001600c60003960016000f300"; // 13 bytes: returns one-byte runtime 0x00
  const childInitBytes = Uint8Array.from(Buffer.from(childInit, "hex"));
  const factoryRuntime =
    "0x" +
    "6c" + childInit + // PUSH13 child initcode
    "600052" + // PUSH1 0 MSTORE (initcode at memory[19..32])
    "6000" + "600d" + "6013" + "6000" + // salt=0, size=13, offset=19, value=0
    "f5" + // CREATE2
    "600055" + // PUSH1 0 SSTORE (store created address at slot 0)
    "00";
  const accounts = EvmAccounts.fromAllocations({ [SENDER]: (100n * BASE_PER_SNN).toString() });
  const deployTx = signTransfer({ privateKey: KEY1, nonce: 0, gasLimit: 800_000n, to: null, data: initcodeFor(factoryRuntime), chainId: EVM_CHAIN_IDS.testnet });
  const entryFrom = (tx) => {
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
  };
  const deployed = await applyEvmEntry(accounts, entryFrom(deployTx), EVM_CHAIN_IDS.testnet);
  assert.equal(deployed.status, 1);
  const factory = deployed.contractAddress;
  const callTx = signTransfer({ privateKey: KEY1, nonce: 1, gasLimit: 800_000n, to: factory, data: "0x", chainId: EVM_CHAIN_IDS.testnet });
  const called = await applyEvmEntry(accounts, entryFrom(callTx), EVM_CHAIN_IDS.testnet);
  assert.equal(called.status, 1);
  const stored = accounts.getStorage(factory, "0x00");
  const created = "0x" + stored.slice(-40);
  const salt = new Uint8Array(32);
  const hash = keccak_256(Uint8Array.from([
    0xff,
    ...Buffer.from(factory.slice(2), "hex"),
    ...salt,
    ...keccak_256(childInitBytes),
  ]));
  const expected = "0x" + Buffer.from(hash.subarray(12)).toString("hex");
  assert.equal(created, expected);
  assert.equal(accounts.codeOf(created), "0x00");
});

test("SNN and EVM account domains fail closed across keys, balances, nonces and Genesis", () => {
  const snn = "snn1" + "ab".repeat(20);
  const evm = "0x" + "ab".repeat(20);
  assert.equal(isValidAddress(evm), false);
  assert.equal(isEvmAddress(snn), false);
  assert.throws(() => evmLedgerKey(snn), (err) => err instanceof EvmError && err.code === "BAD_ADDRESS");
  assert.throws(() => EvmAccounts.fromAllocations({ [snn]: "1" }), (err) => err instanceof EvmError && err.code === "BAD_ADDRESS");
  const ledger = new Ledger("piece23-domain");
  assert.throws(() => ledger.credit(evm, 1n), (err) => err instanceof LedgerError && err.code === "INVALID_RECIPIENT");

  const badEvmGenesis = makeGenesis({ evmAllocations: { [snn]: "1" } });
  assert.throws(() => validateGenesis(badEvmGenesis), (err) => err.code === "BAD_GENESIS");
  const badSnnGenesis = makeGenesis({ allocations: [evm] });
  assert.throws(() => validateGenesis(badSnnGenesis), (err) => err.code === "BAD_GENESIS");
});

test("two independent nodes compute the same state root and receipts for contract blocks", async () => {
  const genesis = makeGenesis();
  const dirs = [mkdtempSync(join(tmpdir(), "snn-piece23-det-a-")), mkdtempSync(join(tmpdir(), "snn-piece23-det-b-"))];
  try {
    const first = new ChainNode({ dataDir: dirs[0], genesis });
    const second = new ChainNode({ dataDir: dirs[1], genesis });
    await first.init();
    await second.init();
    try {
      await rpc(first, "eth_sendRawTransaction", [rawTx({ nonce: 0, to: null, data: initcodeFor(RUNTIME) })]);
      const deployBlock = await commitAssembled(first, genesis);
      const deployState2 = await applyCommitted(second.state, deployBlock, second.tip, genesis, second.blocks);
      const deployReceipts1 = receiptsOfBlock(deployBlock, first.state.evmExecutionResults);
      const deployReceipts2 = receiptsOfBlock(deployBlock, deployState2.evmExecutionResults);
      assert.deepEqual(deployReceipts1, deployReceipts2);
      assert.equal(first.state.evm.root(), deployState2.evm.root());
      assert.equal(first.tip.stateRoot, deployBlock.stateRoot);

      const contract = deployReceipts1[0].receipt.contractAddress;
      assert.ok(contract);
      await rpc(first, "eth_sendRawTransaction", [rawTx({ nonce: 1, to: contract, data: WORD_9, gasLimit: 300_000n })]);
      const callBlock = await commitAssembled(first, genesis);
      const callState2 = await applyCommitted(deployState2, callBlock, deployBlock, genesis, [...second.blocks, deployBlock]);
      const callReceipts1 = receiptsOfBlock(callBlock, first.state.evmExecutionResults);
      const callReceipts2 = receiptsOfBlock(callBlock, callState2.evmExecutionResults);
      assert.deepEqual(callReceipts1, callReceipts2);
      assert.equal(first.state.evm.root(), callState2.evm.root());
      assert.equal(callBlock.stateRoot, first.tip.stateRoot);
      assert.equal(callState2.evm.getStorage(contract, "0x00"), WORD_9);
      assert.equal(callReceipts1[0].receipt.logs.length, callReceipts2[0].receipt.logs.length);
    } finally {
      await first.close();
      await second.close();
    }
  } finally {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }
});

test("restart replays contract state and receipts, and a reorg removes them without double execution", async () => {
  const genesis = makeGenesis();
  const dir = mkdtempSync(join(tmpdir(), "snn-piece23-reorg-"));
  try {
    const node = new ChainNode({ dataDir: dir, genesis });
    await node.init();
    const initial = node.state.evm.get(SENDER).balance;
    const deployRaw = rawTx({ nonce: 0, to: null, data: initcodeFor(RUNTIME) });
    const deployHash = await rpc(node, "eth_sendRawTransaction", [deployRaw]);
    assert.equal(deployHash.error, undefined);
    await commitAssembled(node, genesis);
    const deployReceipt = (await rpc(node, "eth_getTransactionReceipt", [deployHash.result])).result;
    const contract = deployReceipt.contractAddress;
    const callHash = await rpc(node, "eth_sendRawTransaction", [rawTx({ nonce: 1, to: contract, data: WORD_7, gasLimit: 300_000n })]);
    assert.equal(callHash.error, undefined);
    await commitAssembled(node, genesis);
    const callReceipt = (await rpc(node, "eth_getTransactionReceipt", [callHash.result])).result;
    const rootBefore = node.state.evm.root();
    assert.equal(node.state.evm.getStorage(contract, "0x00"), WORD_7);
    await node.close();

    const reopened = new ChainNode({ dataDir: dir, genesis });
    await reopened.init();
    try {
      assert.equal(reopened.state.evm.root(), rootBefore);
      assert.equal(reopened.state.evm.codeOf(contract), RUNTIME);
      assert.equal(reopened.state.evm.getStorage(contract, "0x00"), WORD_7);
      assert.deepEqual((await rpc(reopened, "eth_getTransactionReceipt", [callHash.result])).result, callReceipt);

      // Replace the branch with two empty blocks from genesis: heavier chain without the contract transactions.
      const gb = reopened.blocks[0];
      const b1 = buildBlock({ height: 1, timestamp: gb.timestamp + 10, prevHash: gb.hash, txs: [] });
      const ab1 = await attachStateRoot(genesisState(genesis), b1, gb, genesis);
      const wb1 = withWork(ab1, genesis, gb);
      const stateB1 = await applyBlock(genesisState(genesis), wb1, gb, genesis, [gb, wb1]);
      const b2 = buildBlock({ height: 2, timestamp: wb1.timestamp + 10, prevHash: wb1.hash, txs: [] });
      const ab2 = await attachStateRoot(stateB1, b2, wb1, genesis);
      const wb2 = withWork(ab2, genesis, wb1);
      const stateB2 = await applyBlock(stateB1, wb2, wb1, genesis, [gb, wb1, wb2]);

      reopened.blocks = [gb, wb1, wb2];
      reopened.state = stateB2;
      reopened.evmResultsByHash = new Map();
      reopened.syncReceiptIndex();
      await reopened.pruneMempool();
      assert.equal(reopened.evmReceipt(callHash.result), null);
      assert.equal(reopened.state.evm.codeOf(contract), "0x");
      assert.equal(reopened.state.evm.get(SENDER).nonce, 0);
      assert.equal(reopened.state.evm.get(SENDER).balance, initial);

      // The removed transaction can be submitted once again; a duplicate returns the same id and is not added twice.
      const again = await rpc(reopened, "eth_sendRawTransaction", [deployRaw]);
      assert.equal(again.error, undefined);
      const duplicate = await rpc(reopened, "eth_sendRawTransaction", [deployRaw]);
      assert.equal(duplicate.result, again.result);
      assert.equal(reopened.evmMempool.size, 1);
    } finally {
      await reopened.close();
    }
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
