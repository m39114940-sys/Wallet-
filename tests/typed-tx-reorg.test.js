import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode } from "../node/node.js";
import { handleRpc } from "../node/jsonrpc.js";
import { generateValidatorKey, DEFAULT_STAKE } from "../node/tools.js";
import { createGenesisConfig, applyBlock, buildBlock, genesisState, attachStateRoot, withWork } from "../chain/core.js";
import { signText } from "../chain/crypto.js";
import { voteMessage } from "../chain/core.js";
import { createAccessList2930Tx, createFeeMarket1559Tx } from "@ethereumjs/tx";
import { BASE_PER_SNN, EVM_CHAIN_IDS, TESTNET_GAS_POLICY } from "../evm/params.js";
import { INTRINSIC_GAS } from "../evm/transfer.js";
import { createTestnetCommon } from "../evm/engine.js";

const KEY1 = new Uint8Array(32);
KEY1[31] = 1;
const KEY1_ADDRESS = "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf";
const RECIPIENT = "0x1111111111111111111111111111111111111111";
const hexToBytes = (hex) => Uint8Array.from(Buffer.from(hex.slice(2), "hex"));
const toHex = (bytes) => "0x" + Buffer.from(bytes).toString("hex");

function raw1559({ nonce = 0 } = {}) {
  const tx = createFeeMarket1559Tx(
    { chainId: BigInt(EVM_CHAIN_IDS.testnet), nonce: BigInt(nonce), maxFeePerGas: TESTNET_GAS_POLICY.gasPriceBase, maxPriorityFeePerGas: TESTNET_GAS_POLICY.gasPriceBase, gasLimit: INTRINSIC_GAS, to: hexToBytes(RECIPIENT), value: BASE_PER_SNN, data: new Uint8Array(0), accessList: [] },
    { common: createTestnetCommon(EVM_CHAIN_IDS.testnet) },
  ).sign(KEY1);
  return toHex(tx.serialize());
}

test("a 1559 transaction is removed by a heavier reorg and can be resubmitted once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-typed-reorg-"));
  try {
    const keys = [];
    for (let i = 0; i < 4; i++) keys.push(await generateValidatorKey());
    const config = createGenesisConfig({
      chainId: "snn-typed-reorg",
      timestamp: Date.now() - 60000,
      allocations: [],
      validators: keys.map((k) => ({ publicKey: k.publicKey, stake: DEFAULT_STAKE })),
      maxShareBps: 4000,
      rules: "hybrid-v1",
      powTarget: "0000" + "f".repeat(60),
      stateRootV1: true,
      evmChainId: Number(EVM_CHAIN_IDS.testnet),
      evmAllocations: { [KEY1_ADDRESS]: (10n * BASE_PER_SNN).toString() },
    });
    const node = new ChainNode({ dataDir: dir, genesis: config });
    await node.init();
    const gb = node.blocks[0];

    const raw = raw1559({ nonce: 0 });
    const sent = handleRpc(node, { jsonrpc: "2.0", id: 1, method: "eth_sendRawTransaction", params: [raw] });
    const hash = sent.result;

    const blockA = await node.assemble([]);
    const nextA = await applyBlock(node.state, blockA, gb, config, node.blocks);
    const sigs = [];
    for (let i = 0; i < 3; i++) sigs.push({ validator: keys[i].publicKey, signature: await signText(keys[i].privateKeyDer, voteMessage(config.chainId, "precommit", blockA.height, 0, blockA.hash)) });
    await node.commitBlock({ ...blockA, certificate: { round: 0, signatures: sigs } }, nextA);

    assert.ok(node.evmReceipt(hash));

    const b1 = buildBlock({ height: 1, timestamp: config.timestamp + 10, prevHash: gb.hash, txs: [], evmTxs: [] });
    const ab1 = await attachStateRoot(genesisState(config), b1, gb, config);
    const wb1 = await withWork(ab1, config, gb);
    const stateB1 = await applyBlock(genesisState(config), wb1, gb, config, [gb, wb1]);

    const b2 = buildBlock({ height: 2, timestamp: config.timestamp + 20, prevHash: wb1.hash, txs: [], evmTxs: [] });
    const ab2 = await attachStateRoot(stateB1, b2, wb1, config);
    const wb2 = await withWork(ab2, config, wb1);
    const stateB2 = await applyBlock(stateB1, wb2, wb1, config, [gb, wb1, wb2]);

    node.blocks = [gb, wb1, wb2];
    node.state = stateB2;
    node.syncReceiptIndex();
    await node.pruneMempool();

    assert.equal(node.evmReceipt(hash), null);
    assert.equal(Number(node.state.evm.get(KEY1_ADDRESS).nonce), 0);
    assert.equal(node.state.evm.get(KEY1_ADDRESS).balance, 10n * BASE_PER_SNN);
    assert.deepEqual(node.blocks[1].evmTxs ?? [], []);

    const first = handleRpc(node, { jsonrpc: "2.0", id: 2, method: "eth_sendRawTransaction", params: [raw] });
    assert.equal(first.error, undefined);
    const second = handleRpc(node, { jsonrpc: "2.0", id: 3, method: "eth_sendRawTransaction", params: [raw] });
    assert.equal(second.result, first.result);
    assert.equal(node.evmMempool.size, 1);

    node.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
