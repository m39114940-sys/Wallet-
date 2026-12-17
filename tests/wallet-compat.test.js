// Ethereum-wallet compatibility matrix for the node's JSON-RPC surface.
// A transaction is built and signed with @ethereumjs/tx exactly as an external
// wallet would (EIP-155 legacy, chain id read from eth_chainId), then every call a
// standard wallet makes on "send" is exercised. Unsupported transaction types and
// methods must fail cleanly with JSON-RPC errors, never be accepted or crash.
// docs/wallet-compatibility.md records the matrix; update both together.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLegacyTx, createFeeMarket1559Tx, createAccessList2930Tx } from "@ethereumjs/tx";
import { Common, Mainnet, Hardfork } from "@ethereumjs/common";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { ChainNode } from "../node/node.js";
import { handleRpc, RPC_ERRORS } from "../node/jsonrpc.js";
import { generateValidatorKey, DEFAULT_STAKE } from "../node/tools.js";
import { createGenesisConfig } from "../chain/core.js";
import { createTestnetCommon } from "../evm/engine.js";
import { BASE_PER_SNN, EVM_CHAIN_IDS } from "../evm/params.js";
import { INTRINSIC_GAS } from "../evm/transfer.js";

const KEY = new Uint8Array(32);
KEY[31] = 1;
const ADDRESS = "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf";
const RECIPIENT = "0x1111111111111111111111111111111111111111";
const hexToBytes = (hex) => Uint8Array.from(Buffer.from(hex.slice(2), "hex"));
const toHex = (bytes) => "0x" + Buffer.from(bytes).toString("hex");
const HEX_QUANTITY = /^0x(0|[1-9a-f][0-9a-f]*)$/;

async function withNode(fn) {
  const dir = mkdtempSync(join(tmpdir(), "snn-wallet-compat-"));
  try {
    const keys = [];
    for (let i = 0; i < 4; i++) keys.push(await generateValidatorKey());
    const genesis = createGenesisConfig({
      chainId: "snn-wallet-compat",
      timestamp: Date.now() - 60_000,
      allocations: [],
      validators: keys.map((k) => ({ publicKey: k.publicKey, stake: DEFAULT_STAKE })),
      maxShareBps: 4000,
      rules: "hybrid-v1",
      powTarget: "0000" + "f".repeat(60),
      stateRootV1: true,
      evmChainId: Number(EVM_CHAIN_IDS.testnet),
      evmAllocations: { [ADDRESS]: (10n * BASE_PER_SNN).toString() },
    });
    const node = new ChainNode({ dataDir: dir, genesis });
    await node.init();
    const rpc = (method, params = [], id = 1) => handleRpc(node, { jsonrpc: "2.0", id, method, params });
    await fn({ node, rpc });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a standard wallet send flow works end to end with an independently signed EIP-155 transfer", async () => {
  await withNode(async ({ node, rpc }) => {
    const chainId = rpc("eth_chainId").result;
    assert.match(chainId, HEX_QUANTITY);
    assert.equal(BigInt(chainId), BigInt(EVM_CHAIN_IDS.testnet));
    // net_version is the decimal form of the same id.
    assert.equal(rpc("net_version").result, BigInt(chainId).toString(10));
    for (const method of ["eth_blockNumber", "eth_gasPrice"]) assert.match(rpc(method).result, HEX_QUANTITY, method);
    assert.equal(BigInt(rpc("eth_getBalance", [ADDRESS, "latest"]).result), 10n * BASE_PER_SNN);
    assert.equal(rpc("eth_getTransactionCount", [ADDRESS, "pending"]).result, "0x0");
    const gas = BigInt(rpc("eth_estimateGas", [{ from: ADDRESS, to: RECIPIENT, value: "0x1" }]).result);
    assert.equal(gas, INTRINSIC_GAS);

    const tx = createLegacyTx(
      { nonce: 0n, gasPrice: BigInt(rpc("eth_gasPrice").result), gasLimit: gas, to: hexToBytes(RECIPIENT), value: 1n, data: new Uint8Array(0) },
      { common: createTestnetCommon() },
    ).sign(KEY);
    assert.ok(tx.supports(155), "wallet signature must carry EIP-155 replay protection");
    const raw = toHex(tx.serialize());
    const sent = rpc("eth_sendRawTransaction", [raw]);
    assert.equal(sent.error, undefined, JSON.stringify(sent.error));
    assert.equal(sent.result, toHex(keccak_256(hexToBytes(raw))));
    assert.equal(rpc("eth_getTransactionCount", [ADDRESS, "pending"]).result, "0x1");
    assert.equal(rpc("eth_getTransactionCount", [ADDRESS, "latest"]).result, "0x0");
    // Not yet committed: a wallet polls and receives null, not an error.
    assert.deepEqual(rpc("eth_getTransactionReceipt", [sent.result]), { jsonrpc: "2.0", id: 1, result: null });
    // The same poll uses eth_getTransactionByHash to follow its own transfer: pending, with mined fields null.
    const pending = rpc("eth_getTransactionByHash", [sent.result]).result;
    assert.equal(pending.hash, sent.result);
    assert.equal(pending.blockHash, null);
    assert.equal(pending.blockNumber, null);
    assert.equal(pending.transactionIndex, null);
    assert.equal(pending.from, ADDRESS);
    assert.equal(pending.to, RECIPIENT);
    assert.equal(node.evmMempool.size, 1);
  });
});

test("transactions the node cannot execute are rejected with JSON-RPC errors and never enter the mempool", async () => {
  await withNode(async ({ node, rpc }) => {
    const common = createTestnetCommon();
    const gasPrice = BigInt(rpc("eth_gasPrice").result);
    const base = { nonce: 0n, gasPrice, gasLimit: INTRINSIC_GAS, to: hexToBytes(RECIPIENT), value: 1n, data: new Uint8Array(0) };
    const cases = {
      "signed for Ethereum mainnet (replay from another chain)":
        createLegacyTx(base, { common: new Common({ chain: Mainnet, hardfork: Hardfork.Shanghai }) }).sign(KEY),
      "pre-EIP-155 unprotected signature":
        createLegacyTx(base, { common: new Common({ chain: Mainnet, hardfork: Hardfork.TangerineWhistle }) }).sign(KEY),
      "ERC-20 style call data": createLegacyTx({ ...base, data: hexToBytes("0xa9059cbb") }, { common }).sign(KEY),
      "contract creation": createLegacyTx({ ...base, to: undefined, gasLimit: 100_000n }, { common }).sign(KEY),
      "EIP-1559 typed transaction": createFeeMarket1559Tx(
        { nonce: 0n, maxFeePerGas: gasPrice, maxPriorityFeePerGas: 0n, gasLimit: INTRINSIC_GAS, to: hexToBytes(RECIPIENT), value: 1n, chainId: common.chainId() },
        { common },
      ).sign(KEY),
      "EIP-2930 typed transaction": createAccessList2930Tx({ ...base, chainId: common.chainId() }, { common }).sign(KEY),
    };
    assert.equal(cases["pre-EIP-155 unprotected signature"].v, 27n, "fixture must really be unprotected");
    for (const [name, tx] of Object.entries(cases)) {
      const res = rpc("eth_sendRawTransaction", [toHex(tx.serialize())]);
      assert.equal(res.result, undefined, `${name} was accepted`);
      assert.ok([RPC_ERRORS.INVALID_PARAMS, RPC_ERRORS.TX_REJECTED].includes(res.error?.code), `${name}: ${JSON.stringify(res)}`);
    }
    for (const junk of ["0x", "0x1234", "not-hex", 42, null]) {
      const res = rpc("eth_sendRawTransaction", [junk]);
      assert.ok(res.error, `junk ${String(junk)} accepted`);
    }
    assert.equal(node.evmMempool.size, 0);
  });
});

// A wallet asks for a block header, the recipient code, its own accounts and the sync flag before it will
// sign anything. Each answer must be accurate or explicitly empty, never a fabricated value.
test("the block, code, account and sync methods a wallet calls before a send answer accurately", async () => {
  await withNode(async ({ node, rpc }) => {
    const dataHex = (value) => (value.startsWith("0x") ? value : "0x" + value);
    assert.deepEqual(rpc("eth_accounts").result, []);
    assert.equal(rpc("eth_syncing").result, false);
    assert.equal(rpc("eth_getCode", [RECIPIENT, "latest"]).result, "0x");

    const block = rpc("eth_getBlockByNumber", ["latest", false]).result;
    assert.equal(block.number, rpc("eth_blockNumber").result);
    assert.equal(block.hash, dataHex(node.tip.hash));
    assert.equal(block.parentHash, dataHex(node.tip.prevHash));
    assert.equal(block.transactionsRoot, dataHex(node.tip.merkleRoot));
    assert.equal(block.timestamp, "0x" + Math.floor(node.tip.timestamp / 1000).toString(16));
    assert.equal(block.baseFeePerGas, undefined, "a base fee would push wallets onto unsupported EIP-1559");
    assert.deepEqual(block.uncles, []);
    assert.ok(Array.isArray(block.transactions));
    assert.equal(block.gasUsed, "0x0", "the genesis block carries no EVM entries");

    assert.equal(rpc("eth_getBlockByNumber", ["earliest", false]).result.number, "0x0");
    assert.equal(rpc("eth_getBlockByNumber", ["0x0", false]).result.hash, dataHex(node.blocks[0].hash));
    assert.equal(rpc("eth_getBlockByNumber", ["pending", false]).result.number, block.number);

    for (const [method, params] of [
      ["eth_getBlockByNumber", ["0x" + (node.tip.height + 1).toString(16), false]],
      ["eth_getBlockByNumber", ["finalized", false]],
      ["eth_getBlockByNumber", ["latest", true]],
      ["eth_getCode", ["0x1234", "latest"]],
    ]) {
      assert.equal(rpc(method, params).error?.code, RPC_ERRORS.INVALID_PARAMS, `${method} ${JSON.stringify(params)}`);
    }
  });
});

// Methods common wallets call that this node does not implement yet. Pinned so that
// adding one is a deliberate change that also updates docs/wallet-compatibility.md.
const NOT_IMPLEMENTED = [
  ["eth_getBlockByHash", ["0x" + "0".repeat(64), false]],
  ["eth_feeHistory", ["0x1", "latest", []]],
  ["eth_maxPriorityFeePerGas", []],
  ["eth_getLogs", [{}]],
];

test("wallet methods that are not implemented answer METHOD_NOT_FOUND instead of a wrong value", async () => {
  await withNode(async ({ rpc }) => {
    for (const [method, params] of NOT_IMPLEMENTED) {
      assert.equal(rpc(method, params).error?.code, RPC_ERRORS.METHOD_NOT_FOUND, method);
    }
  });
});

test("batches keep request ids and order, including string ids and per-entry errors", async () => {
  await withNode(async ({ node }) => {
    const res = handleRpc(node, [
      { jsonrpc: "2.0", id: "a", method: "eth_chainId", params: [] },
      { jsonrpc: "2.0", id: 7, method: "eth_unknown", params: [] },
      { jsonrpc: "2.0", id: 8, method: "eth_getBalance", params: [ADDRESS, "latest"] },
    ]);
    assert.deepEqual(res.map((entry) => entry.id), ["a", 7, 8]);
    assert.match(res[0].result, HEX_QUANTITY);
    assert.equal(res[1].error.code, RPC_ERRORS.METHOD_NOT_FOUND);
    assert.match(res[2].result, HEX_QUANTITY);
  });
});
