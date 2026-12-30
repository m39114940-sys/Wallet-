// Piece 24 part B: EVM mempool and contract-transaction restart durability.
// Covers hard/graceful restart, crash windows, stale pending cache, settled replay,
// reorg restart, corrupt/rolled-back durable state, and admission write failures.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAccessList2930Tx, createFeeMarket1559Tx } from "@ethereumjs/tx";
import { ChainNode } from "../node/node.js";
import { handleRpc, RPC_ERRORS } from "../node/jsonrpc.js";
import { generateValidatorKey, DEFAULT_STAKE } from "../node/tools.js";
import {
  applyBlock,
  attachStateRoot,
  buildBlock,
  createGenesisConfig,
  genesisBlock,
  genesisState,
  voteMessage,
  withWork,
} from "../chain/core.js";
import { signText } from "../chain/crypto.js";
import { MempoolStore } from "../node/mempool-store.js";
import { signTransfer } from "../evm/tx.js";
import { createTestnetCommon } from "../evm/engine.js";
import { BASE_PER_SNN, EVM_CHAIN_IDS, TESTNET_GAS_POLICY } from "../evm/params.js";

const KEY1 = new Uint8Array(32);
KEY1[31] = 1;
const SENDER = "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf";
const OTHER = "0x1111111111111111111111111111111111111111";
const EASY = "0000" + "f".repeat(60);
const TESTNET_ID = Number(EVM_CHAIN_IDS.testnet);
const GAS = TESTNET_GAS_POLICY.gasPriceBase;
const WORD_7 = "0x" + "00".repeat(31) + "07";
const WORD_9 = "0x" + "00".repeat(31) + "09";
const MAX_STORE_ENTRIES = 5000;
const MAX_STORE_BYTES = 8 * 1024 * 1024;

// Runtime: calldata word -> slot 0; return the word.
const RUNTIME = "0x6000358060005560005260206000f3";

const toHex = (bytes) => "0x" + Buffer.from(bytes).toString("hex");
const bytesFromHex = (hex) => Uint8Array.from(Buffer.from(hex.slice(2), "hex"));

function initcodeFor(runtimeHex) {
  const runtime = runtimeHex.slice(2);
  const len = runtime.length / 2;
  assert.ok(len > 0 && len <= 255);
  return "0x60" + len.toString(16).padStart(2, "0") + "80" + "600b" + "6000" + "39" + "6000" + "f3" + runtime;
}

const keys = [];
for (let i = 0; i < 4; i++) keys.push(await generateValidatorKey());

function makeGenesis(chainId) {
  return createGenesisConfig({
    chainId,
    timestamp: 1_700_000_000_000,
    allocations: [],
    validators: keys.map((k) => ({ publicKey: k.publicKey, stake: DEFAULT_STAKE })),
    maxShareBps: 4000,
    rules: "hybrid-v1",
    powTarget: EASY,
    stateRootV1: true,
    evmChainId: TESTNET_ID,
    evmAllocations: { [SENDER]: (100n * BASE_PER_SNN).toString() },
  });
}

function rawLegacy({ nonce, to = null, data = "0x", gasLimit = 600_000n }) {
  const tx = signTransfer({
    privateKey: KEY1,
    nonce,
    gasLimit,
    to,
    value: 0n,
    data,
    chainId: EVM_CHAIN_IDS.testnet,
  });
  return toHex(tx.serialize());
}

function raw1559({ nonce, to = null, data = "0x", gasLimit = 600_600n }) {
  const tx = createFeeMarket1559Tx(
    {
      chainId: BigInt(TESTNET_ID),
      nonce: BigInt(nonce),
      maxFeePerGas: GAS,
      maxPriorityFeePerGas: 0n,
      gasLimit,
      to: to === null ? undefined : bytesFromHex(to),
      value: 0n,
      data: bytesFromHex(data),
      accessList: [],
    },
    { common: createTestnetCommon(EVM_CHAIN_IDS.testnet) },
  ).sign(KEY1);
  return toHex(tx.serialize());
}

function raw2930({ nonce, to = null, data = "0x", gasLimit = 600_600n }) {
  const tx = createAccessList2930Tx(
    {
      chainId: BigInt(TESTNET_ID),
      nonce: BigInt(nonce),
      gasPrice: GAS,
      gasLimit,
      to: to === null ? undefined : bytesFromHex(to),
      value: 0n,
      data: bytesFromHex(data),
      accessList: [],
    },
    { common: createTestnetCommon(EVM_CHAIN_IDS.testnet) },
  ).sign(KEY1);
  return toHex(tx.serialize());
}

const rpc = (node, method, params) => handleRpc(node, { jsonrpc: "2.0", id: 1, method, params });

async function sendRaw(node, raw) {
  const out = rpc(node, "eth_sendRawTransaction", [raw]);
  return out && typeof out.then === "function" ? await out : out;
}

async function certify(block, genesis) {
  const signatures = [];
  for (let i = 0; i < 3; i++) {
    signatures.push({
      validator: keys[i].publicKey,
      signature: await signText(
        keys[i].privateKeyDer,
        voteMessage(genesis.chainId, "precommit", block.height, 0, block.hash),
      ),
    });
  }
  return { ...block, certificate: { round: 0, signatures } };
}

async function commitAssembled(node, genesis) {
  const block = await node.assemble([]);
  const next = await applyBlock(node.state, block, node.tip, genesis, node.blocks);
  await node.commitBlock(await certify(block, genesis), next);
  return block;
}

async function withNode(genesis, fn, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "snn-p24-b-"));
  const node = new ChainNode({ dataDir: dir, genesis, ...options });
  await node.init();
  try {
    await fn(node, dir);
  } finally {
    try { await node.close(); } catch {}
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

test("legacy, EIP-1559 and EIP-2930 contract transactions survive a hard crash and execute once", async () => {
  const genesis = makeGenesis("snn-p24-b-hard-crash");
  const dir = mkdtempSync(join(tmpdir(), "snn-p24-b-live-"));
  const crashDir = mkdtempSync(join(tmpdir(), "snn-p24-b-crash-"));
  let node;
  let survivor;
  let reopened;
  try {
    node = new ChainNode({ dataDir: dir, genesis });
    await node.init();
    const initcode = initcodeFor(RUNTIME);
    const raws = [
      rawLegacy({ nonce: 0, data: initcode }),
      raw1559({ nonce: 1, data: initcode }),
      raw2930({ nonce: 2, data: initcode }),
    ];
    const hashes = [];
    for (const raw of raws) {
      const sent = await sendRaw(node, raw);
      assert.equal(sent.error, undefined, JSON.stringify(sent.error));
      hashes.push(sent.result);
    }
    assert.equal(node.evmMempool.size, 3);
    assert.equal(node.mempoolStore.entries.length, 3);
    assert.ok(node.mempoolStore.entries.every((record) => record.kind === "evm-entry"));
    const expectedEntries = [...node.evmMempool.values()];

    // Copy the durable files while the node is still running and has not assembled a block.
    // This is the state after a hard crash between admission and execution.
    cpSync(dir, crashDir, {
      recursive: true,
      filter: (source) => !source.includes(".snn-node-lock"),
    });

    survivor = new ChainNode({ dataDir: crashDir, genesis });
    await survivor.init();
    assert.equal(survivor.tip.height, 0);
    assert.equal(survivor.evmMempool.size, 3);
    assert.deepEqual([...survivor.evmMempool.values()], expectedEntries);

    // A graceful restart keeps the same pending entries before the first block is built.
    await survivor.close();
    survivor = new ChainNode({ dataDir: crashDir, genesis });
    await survivor.init();
    assert.equal(survivor.evmMempool.size, 3);
    assert.deepEqual([...survivor.evmMempool.values()], expectedEntries);

    const block = await commitAssembled(survivor, genesis);
    assert.equal(block.evmTxs.length, 3);
    assert.equal(survivor.evmMempool.size, 0);
    assert.equal(survivor.mempoolStore.entries.length, 0);
    assert.equal(survivor.state.evm.get(SENDER).nonce, 3);
    const types = [];
    const contracts = [];
    for (const hash of hashes) {
      const receipt = rpc(survivor, "eth_getTransactionReceipt", [hash]).result;
      assert.equal(receipt.status, "0x1");
      types.push(receipt.type);
      contracts.push(receipt.contractAddress);
      assert.equal(rpc(survivor, "eth_getCode", [receipt.contractAddress, "latest"]).result, RUNTIME);
    }
    assert.deepEqual(types, ["0x0", "0x2", "0x1"]);
    assert.equal(new Set(contracts).size, 3);
    await survivor.close();
    survivor = null;

    reopened = new ChainNode({ dataDir: crashDir, genesis });
    await reopened.init();
    assert.equal(reopened.evmMempool.size, 0);
    assert.equal(reopened.evmMempoolState, null);
    assert.equal(reopened.state.evm.get(SENDER).nonce, 3);
    for (const [index, hash] of hashes.entries()) {
      const receipt = rpc(reopened, "eth_getTransactionReceipt", [hash]).result;
      assert.equal(receipt.type, types[index]);
      assert.equal(receipt.contractAddress, contracts[index]);
    }
    const before = reopened.state.evm.root();
    const replay = await sendRaw(reopened, raws[0]);
    assert.equal(replay.result, undefined);
    assert.equal(replay.error.code, RPC_ERRORS.TX_REJECTED);
    assert.equal(replay.error.data.reason, "BAD_EVM_TX");
    assert.equal(reopened.evmMempool.size, 0);
    assert.equal(reopened.state.evm.get(SENDER).nonce, 3);
    assert.equal(reopened.state.evm.root(), before);
  } finally {
    try { if (reopened) await reopened.close(); } catch {}
    try { if (survivor) await survivor.close(); } catch {}
    try { if (node) await node.close(); } catch {}
    rmSync(crashDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("restart drops a stale committed EVM entry but keeps a still-valid pending contract call", async () => {
  const genesis = makeGenesis("snn-p24-b-crash-window");
  const dir = mkdtempSync(join(tmpdir(), "snn-p24-b-window-"));
  let node;
  let reopened;
  try {
    node = new ChainNode({ dataDir: dir, genesis });
    await node.init();
    const deploy = await sendRaw(node, rawLegacy({ nonce: 0, data: initcodeFor(RUNTIME) }));
    assert.equal(deploy.error, undefined);
    await commitAssembled(node, genesis);
    const contract = rpc(node, "eth_getTransactionReceipt", [deploy.result]).result.contractAddress;

    const firstCall = rawLegacy({ nonce: 1, to: contract, data: WORD_7, gasLimit: 300_000n });
    const firstSent = await sendRaw(node, firstCall);
    assert.equal(firstSent.error, undefined);
    const block = await node.assemble([]);
    assert.equal(block.evmTxs.length, 1);

    const secondCall = rawLegacy({ nonce: 2, to: contract, data: WORD_9, gasLimit: 300_000n });
    const secondSent = await sendRaw(node, secondCall);
    assert.equal(secondSent.error, undefined);
    assert.equal(node.evmMempool.size, 2);

    const next = await applyBlock(node.state, block, node.tip, genesis, node.blocks);
    const certified = await certify(block, genesis);
    node.mempoolStore.save = () => {
      const err = new Error("ENOSPC");
      err.code = "MEMPOOL_WRITE_FAILED";
      throw err;
    };
    await assert.rejects(node.commitBlock(certified, next), (err) => err.code === "MEMPOOL_WRITE_FAILED");
    assert.equal(node.storageFault?.code, "MEMPOOL_WRITE_FAILED");
    await node.close();
    node = null;

    reopened = new ChainNode({ dataDir: dir, genesis });
    await reopened.init();
    assert.ok(rpc(reopened, "eth_getTransactionReceipt", [firstSent.result]).result);
    assert.equal(rpc(reopened, "eth_getTransactionReceipt", [secondSent.result]).result, null);
    assert.equal(reopened.evmMempool.size, 1);
    assert.deepEqual([...reopened.evmMempool.values()].map((entry) => entry.nonce), ["2"]);
    assert.equal(reopened.state.evm.getStorage(contract, "0x00"), WORD_7);
    assert.equal(reopened.mempoolStore.entries.length, 1);
    assert.equal(reopened.mempoolStore.entries[0].kind, "evm-entry");

    const finalBlock = await commitAssembled(reopened, genesis);
    assert.equal(finalBlock.evmTxs.length, 1);
    assert.equal(reopened.evmMempool.size, 0);
    assert.equal(reopened.state.evm.getStorage(contract, "0x00"), WORD_9);
    assert.equal(rpc(reopened, "eth_getTransactionReceipt", [secondSent.result]).result.status, "0x1");
    assert.equal(reopened.state.evm.get(SENDER).nonce, 3);
  } finally {
    try { if (reopened) await reopened.close(); } catch {}
    try { if (node) await node.close(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});

test("restart after a reorg that drops the contract block does not re-execute the old transaction", async () => {
  const genesis = makeGenesis("snn-p24-b-reorg");
  const dir = mkdtempSync(join(tmpdir(), "snn-p24-b-reorg-"));
  let node;
  let reopened;
  let restarted;
  try {
    node = new ChainNode({ dataDir: dir, genesis });
    await node.init();
    const raw = rawLegacy({ nonce: 0, data: initcodeFor(RUNTIME) });
    const sent = await sendRaw(node, raw);
    assert.equal(sent.error, undefined);
    await commitAssembled(node, genesis);
    assert.equal(node.state.evm.get(SENDER).nonce, 1);
    const oldReceipt = rpc(node, "eth_getTransactionReceipt", [sent.result]).result;
    assert.ok(oldReceipt.contractAddress);
    await node.close();
    node = null;

    // Replace the stored branch with two empty certified blocks that drop the contract block.
    const gb = genesisBlock(genesis);
    const baseState = genesisState(genesis);
    const b1 = await attachStateRoot(
      baseState,
      buildBlock({ height: 1, timestamp: gb.timestamp + 1000, prevHash: gb.hash, txs: [] }),
      gb,
      genesis,
    );
    const w1 = withWork(b1, genesis, gb);
    const c1 = await certify(w1, genesis);
    const state1 = await applyBlock(baseState, c1, gb, genesis, [gb, c1]);
    const b2 = await attachStateRoot(
      state1,
      buildBlock({ height: 2, timestamp: c1.timestamp + 1000, prevHash: c1.hash, txs: [] }),
      c1,
      genesis,
    );
    const w2 = withWork(b2, genesis, c1);
    const c2 = await certify(w2, genesis);
    await applyBlock(state1, c2, c1, genesis, [gb, c1, c2]);
    writeFileSync(join(dir, "chain.json"), JSON.stringify({ blocks: [gb, c1, c2] }), "utf8");

    reopened = new ChainNode({ dataDir: dir, genesis });
    await reopened.init();
    assert.equal(reopened.tip.height, 2);
    assert.equal(reopened.evmMempool.size, 0);
    assert.equal(reopened.evmMempoolState, null);
    assert.equal(rpc(reopened, "eth_getTransactionReceipt", [sent.result]).result, null);
    assert.equal(reopened.state.evm.get(SENDER).nonce, 0);
    assert.equal(rpc(reopened, "eth_getCode", [oldReceipt.contractAddress, "latest"]).result, "0x");

    // The dropped transaction is still valid again, so it can be accepted once and survive restart.
    const again = await sendRaw(reopened, raw);
    assert.equal(again.error, undefined);
    assert.equal(reopened.evmMempool.size, 1);
    await reopened.close();
    reopened = null;

    restarted = new ChainNode({ dataDir: dir, genesis });
    await restarted.init();
    assert.equal(restarted.evmMempool.size, 1);
    await commitAssembled(restarted, genesis);
    assert.equal(restarted.state.evm.get(SENDER).nonce, 1);
    const newReceipt = rpc(restarted, "eth_getTransactionReceipt", [again.result]).result;
    assert.equal(newReceipt.status, "0x1");
    assert.ok(newReceipt.contractAddress);
  } finally {
    try { if (restarted) await restarted.close(); } catch {}
    try { if (reopened) await reopened.close(); } catch {}
    try { if (node) await node.close(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});

test("corrupt, truncated and rolled-back durable mempool files refuse startup with stable codes", async () => {
  const genesis = makeGenesis("snn-p24-b-corrupt");
  const identity = `${genesis.chainId}|${genesisBlock(genesis).hash}`;
  const seed = async (tag) => {
    const dir = mkdtempSync(join(tmpdir(), `snn-p24-b-${tag}-`));
    const node = new ChainNode({ dataDir: dir, genesis });
    await node.init();
    const first = await sendRaw(node, rawLegacy({ nonce: 0, data: initcodeFor(RUNTIME) }));
    assert.equal(first.error, undefined);
    return { dir, node };
  };

  // Truncated state file.
  {
    const { dir, node } = await seed("trunc");
    try {
      await node.close();
      const text = readFileSync(join(dir, "mempool.json"), "utf8");
      writeFileSync(join(dir, "mempool.json"), text.slice(0, Math.max(1, Math.floor(text.length / 2))), "utf8");
      const reopened = new ChainNode({ dataDir: dir, genesis });
      await assert.rejects(reopened.init(), (err) => err.code === "MEMPOOL_CORRUPT_JSON");
    } finally {
      try { await node.close(); } catch {}
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // Corrupt high-water sidecar.
  {
    const { dir, node } = await seed("sidecar");
    try {
      await node.close();
      writeFileSync(join(dir, "mempool.json.highwater.json"), "{corrupt", "utf8");
      const reopened = new ChainNode({ dataDir: dir, genesis });
      await assert.rejects(reopened.init(), (err) => err.code === "MEMPOOL_SIDECAR_CORRUPT");
    } finally {
      try { await node.close(); } catch {}
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // Corrupt EVM record inside a structurally valid snapshot.
  {
    const { dir, node } = await seed("record");
    try {
      await node.close();
      const store = new MempoolStore(join(dir, "mempool.json"), {
        identity,
        maxEntries: MAX_STORE_ENTRIES,
        maxBytes: MAX_STORE_BYTES,
      });
      store.load();
      store.save([{ kind: "evm-entry", entry: { bogus: true } }]);
      const reopened = new ChainNode({ dataDir: dir, genesis });
      await assert.rejects(reopened.init(), (err) => err.code === "MEMPOOL_CORRUPT");
    } finally {
      try { await node.close(); } catch {}
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // Rolled-back state file: an older valid snapshot while the newer sidecar survives.
  {
    const dir = mkdtempSync(join(tmpdir(), "snn-p24-b-rollback-"));
    const node = new ChainNode({ dataDir: dir, genesis });
    try {
      await node.init();
      const first = await sendRaw(node, rawLegacy({ nonce: 0, data: initcodeFor(RUNTIME) }));
      assert.equal(first.error, undefined);
      const oldState = readFileSync(join(dir, "mempool.json"));
      const second = await sendRaw(node, rawLegacy({ nonce: 1, data: initcodeFor(RUNTIME) }));
      assert.equal(second.error, undefined);
      await node.close();
      writeFileSync(join(dir, "mempool.json"), oldState);
      const reopened = new ChainNode({ dataDir: dir, genesis });
      await assert.rejects(reopened.init(), (err) => err.code === "MEMPOOL_ROLLBACK");
    } finally {
      try { await node.close(); } catch {}
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("disk full or write failure during EVM admission fails closed and does not accept the transaction", async () => {
  const genesis = makeGenesis("snn-p24-b-write-fail");
  const dir = mkdtempSync(join(tmpdir(), "snn-p24-b-write-"));
  let node;
  let reopened;
  try {
    node = new ChainNode({ dataDir: dir, genesis });
    await node.init();
    node.mempoolStore.save = () => {
      const err = new Error("ENOSPC");
      err.code = "MEMPOOL_WRITE_FAILED";
      throw err;
    };
    const res = await sendRaw(node, rawLegacy({ nonce: 0, data: initcodeFor(RUNTIME) }));
    assert.equal(res.result, undefined);
    assert.equal(res.error.code, RPC_ERRORS.TX_REJECTED);
    assert.equal(res.error.data.reason, "MEMPOOL_WRITE_FAILED");
    assert.equal(node.evmMempool.size, 0);
    assert.equal(node.evmMempoolBytes, 0);
    assert.equal(node.evmMempoolState, null);
    assert.equal(node.mempoolStore.entries.length, 0);
    assert.equal(node.storageFault?.code, "MEMPOOL_WRITE_FAILED");
    await node.close();
    node = null;

    reopened = new ChainNode({ dataDir: dir, genesis });
    await reopened.init();
    assert.equal(reopened.evmMempool.size, 0);
    assert.equal(reopened.mempoolStore.entries.length, 0);
    assert.equal(reopened.tip.height, 0);
  } finally {
    try { if (reopened) await reopened.close(); } catch {}
    try { if (node) await node.close(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SNN and EVM mempool entries share the existing durable snapshot without widening limits", async () => {
  const genesis = makeGenesis("snn-p24-b-shared");
  await withNode(genesis, async (node) => {
    assert.equal(node.mempoolStore.maxEntries, MAX_STORE_ENTRIES);
    assert.equal(node.mempoolStore.maxBytes, MAX_STORE_BYTES);
    const sent = await sendRaw(node, rawLegacy({ nonce: 0, data: initcodeFor(RUNTIME) }));
    assert.equal(sent.error, undefined);
    assert.equal(node.mempoolStore.entries.length, 1);
    assert.equal(node.evmMempool.size, 1);
    assert.equal(node.maxMempoolBytes, MAX_STORE_BYTES);
  });
});
