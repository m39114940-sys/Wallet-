import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAccessList2930Tx, createFeeMarket1559Tx } from "@ethereumjs/tx";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { ChainNode } from "../node/node.js";
import { handleRpc, RPC_ERRORS } from "../node/jsonrpc.js";
import { generateValidatorKey, DEFAULT_STAKE } from "../node/tools.js";
import { createGenesisConfig } from "../chain/core.js";
import { createTestnetCommon } from "../evm/engine.js";
import { BASE_PER_SNN, EVM_CHAIN_IDS, TESTNET_GAS_POLICY } from "../evm/params.js";
import { INTRINSIC_GAS, applyTransferEntry } from "../evm/transfer.js";
import { decodeTypedTx, validateAccessList } from "../evm/typed-tx.js";
import { receiptsOfBlock } from "../chain/receipts.js";
import { applyBlock, buildBlock, voteMessage } from "../chain/core.js";
import { signText } from "../chain/crypto.js";

const KEY1 = new Uint8Array(32);
KEY1[31] = 1;
const KEY1_ADDRESS = "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf";
const RECIPIENT = "0x1111111111111111111111111111111111111111";
const hexToBytes = (hex) => Uint8Array.from(Buffer.from(hex.slice(2), "hex"));
const toHex = (bytes) => "0x" + Buffer.from(bytes).toString("hex");

async function withNode(fn) {
  const dir = mkdtempSync(join(tmpdir(), "snn-typed-"));
  try {
    const keys = [];
    for (let i = 0; i < 4; i++) keys.push(await generateValidatorKey());
    const genesis = createGenesisConfig({
      chainId: "snn-typed",
      timestamp: Date.now() - 60_000,
      allocations: [],
      validators: keys.map((k) => ({ publicKey: k.publicKey, stake: DEFAULT_STAKE })),
      maxShareBps: 4000,
      rules: "hybrid-v1",
      powTarget: "0000" + "f".repeat(60),
      stateRootV1: true,
      evmChainId: Number(EVM_CHAIN_IDS.testnet),
      evmAllocations: { [KEY1_ADDRESS]: (10n * BASE_PER_SNN).toString() },
    });
    const node = new ChainNode({ dataDir: dir, genesis });
    await node.init();
    await fn(node, keys, genesis);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const send = (node, raw) => handleRpc(node, { jsonrpc: "2.0", id: 1, method: "eth_sendRawTransaction", params: [raw] });

function raw2930({ nonce = 0, chainId = EVM_CHAIN_IDS.testnet, accessList = [] } = {}) {
  const tx = createAccessList2930Tx(
    { chainId: BigInt(chainId), nonce: BigInt(nonce), gasPrice: TESTNET_GAS_POLICY.gasPriceBase, gasLimit: INTRINSIC_GAS, to: hexToBytes(RECIPIENT), value: BASE_PER_SNN, data: new Uint8Array(0), accessList },
    { common: createTestnetCommon(chainId) },
  ).sign(KEY1);
  return toHex(tx.serialize());
}

function raw1559({ nonce = 0, chainId = EVM_CHAIN_IDS.testnet, maxFee = TESTNET_GAS_POLICY.gasPriceBase, maxPriority = TESTNET_GAS_POLICY.gasPriceBase, accessList = [] } = {}) {
  const tx = createFeeMarket1559Tx(
    { chainId: BigInt(chainId), nonce: BigInt(nonce), maxFeePerGas: maxFee, maxPriorityFeePerGas: maxPriority, gasLimit: INTRINSIC_GAS, to: hexToBytes(RECIPIENT), value: BASE_PER_SNN, data: new Uint8Array(0), accessList },
    { common: createTestnetCommon(chainId) },
  ).sign(KEY1);
  return toHex(tx.serialize());
}

test("typed 2930 transaction is accepted into the mempool", async () => {
  await withNode(async (node) => {
    const raw = raw2930({ nonce: 0 });
    const res = send(node, raw);
    assert.equal(res.error, undefined);
    assert.equal(res.result, "0x" + Buffer.from(keccak_256(hexToBytes(raw))).toString("hex"));
    assert.equal(node.evmMempool.size, 1);
  });
});

test("typed 1559 transaction is accepted into the mempool", async () => {
  await withNode(async (node) => {
    const raw = raw1559({ nonce: 0 });
    const res = send(node, raw);
    assert.equal(res.error, undefined);
    assert.equal(res.result, "0x" + Buffer.from(keccak_256(hexToBytes(raw))).toString("hex"));
    assert.equal(node.evmMempool.size, 1);
  });
});

test("typed transaction with wrong chainId is rejected", async () => {
  await withNode(async (node) => {
    const raw = raw2930({ nonce: 0, chainId: 999999n });
    const res = send(node, raw);
    assert.equal(res.error.code, RPC_ERRORS.INVALID_PARAMS);
    assert.equal(node.evmMempool.size, 0);
  });
});

test("malformed 0x02 payload is rejected as invalid params", async () => {
  await withNode(async (node) => {
    const res = send(node, "0x02c0");
    assert.equal(res.error.code, RPC_ERRORS.INVALID_PARAMS);
    assert.equal(node.evmMempool.size, 0);
  });
});

// A wallet cannot build these through @ethereumjs/tx, but a peer can send such an entry inside a block,
// so the execution path itself must refuse it. Validation runs before any account is read.
test("execution refuses maxPriority > maxFee and an oversized accessList", () => {
  const base = decodeTypedTx(raw1559({ nonce: 0 }), EVM_CHAIN_IDS.testnet).entry;
  const tooMuchPriority = { ...base, maxPriorityFeePerGas: String(BigInt(base.maxFeePerGas) + 1n) };
  assert.throws(() => applyTransferEntry({}, tooMuchPriority, EVM_CHAIN_IDS.testnet), /priority/i);
  const bigList = { ...base, accessList: Array.from({ length: 17 }, () => ({ address: RECIPIENT, storageKeys: [] })) };
  assert.throws(() => applyTransferEntry({}, bigList, EVM_CHAIN_IDS.testnet), /too many entries/i);
  const wrongChain = { ...base, chainId: 999999 };
  assert.throws(() => applyTransferEntry({}, wrongChain, EVM_CHAIN_IDS.testnet), /chain/i);
});

test("typed transaction with bad signature is rejected", async () => {
  await withNode(async (node) => {
    const raw = raw2930({ nonce: 0 });
    const bytes = Buffer.from(hexToBytes(raw));
    bytes[bytes.length - 1] ^= 1; // flip one signature byte
    const res = send(node, toHex(bytes));
    assert.ok(res.error, "expected rejection");
    assert.equal(node.evmMempool.size, 0);
  });
});

test("replay same nonce is rejected", async () => {
  await withNode(async (node) => {
    const raw = raw2930({ nonce: 0 });
    const first = send(node, raw);
    assert.equal(first.error, undefined);
    const second = send(node, raw);
    // same raw → known → returns same hash, no new entry
    assert.equal(second.result, first.result);
    assert.equal(node.evmMempool.size, 1);
    // a second distinct tx with same nonce is rejected
    const raw2 = raw1559({ nonce: 0 });
    const res = send(node, raw2);
    assert.equal(res.error.code, RPC_ERRORS.TX_REJECTED);
    assert.equal(node.evmMempool.size, 1);
  });
});

test("raw hash equals receipt hash for typed 2930", async () => {
  await withNode(async (node, keys, genesis) => {
    const raw = raw2930({ nonce: 0 });
    const sent = send(node, raw);
    const hash = sent.result;
    // commit block
    const block = await node.assemble([]);
    const next = await applyBlock(node.state, block, node.tip, genesis, node.blocks);
    const signatures = [];
    for (let i = 0; i < 3; i++) {
      signatures.push({ validator: keys[i].publicKey, signature: await signText(keys[i].privateKeyDer, voteMessage(genesis.chainId, "precommit", block.height, 0, block.hash)) });
    }
    const certified = { ...block, certificate: { round: 0, signatures } };
    await node.commitBlock(certified, next);
    const receipt = handleRpc(node, { jsonrpc: "2.0", id: 2, method: "eth_getTransactionReceipt", params: [hash] }).result;
    assert.equal(receipt.transactionHash, hash);
    assert.equal(receipt.status, "0x1");
    assert.equal(receipt.type, "0x1");
  });
});


test("receipt preserves the EIP-1559 transaction type", () => {
  const entry = decodeTypedTx(raw1559({ nonce: 0 }), EVM_CHAIN_IDS.testnet).entry;
  const [result] = receiptsOfBlock({ evmTxs: [entry], hash: "0x" + "ab".repeat(32), height: 7 });
  assert.equal(result.receipt.type, "0x2");
});

test("access-list addresses and storage keys require the 0x prefix", () => {
  assert.throws(() => validateAccessList([{ address: "1".repeat(40), storageKeys: [] }]), /bad address/i);
  assert.throws(() => validateAccessList([{ address: RECIPIENT, storageKeys: ["1".repeat(64)] }]), /bad key/i);
  assert.doesNotThrow(() => validateAccessList([{ address: RECIPIENT, storageKeys: ["0x" + "1".repeat(64)] }]));
});
