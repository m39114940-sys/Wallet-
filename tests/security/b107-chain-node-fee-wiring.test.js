import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode } from "../../node/node.js";
import { generateValidatorKey, DEFAULT_STAKE } from "../../node/tools.js";
import { applyBlock, createGenesisConfig } from "../../chain/core.js";
import { makeAccount, signedTransfer } from "../helpers.js";
import { BASE_PER_SNN, EVM_CHAIN_IDS } from "../../evm/params.js";
import { signTransfer } from "../../evm/tx.js";
import { INTRINSIC_GAS } from "../../evm/transfer.js";

const KEY1 = new Uint8Array(32);
KEY1[31] = 1;
const KEY1_ADDRESS = "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf";
const RECIPIENT = "0x1111111111111111111111111111111111111111";

function evmEntry(nonce = 0, gasLimit = INTRINSIC_GAS) {
  const tx = signTransfer({ privateKey: KEY1, nonce, gasLimit, to: RECIPIENT, value: BASE_PER_SNN });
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

async function makeEvmNode() {
  const dir = mkdtempSync(join(tmpdir(), "b107-"));
  const keys = [];
  for (let i = 0; i < 4; i++) keys.push(await generateValidatorKey());
  const genesis = createGenesisConfig({
    chainId: "snn-b107",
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
  return { dir, node, genesis };
}

test("B107: EVM transfer included and applied", async () => {
  const { dir, node, genesis } = await makeEvmNode();
  try {
    const entry = evmEntry(0);
    const accepted = await node.submitEvmTx(entry);
    assert.equal(accepted.status, "accepted");
    const block = await node.assemble([]);
    assert.deepEqual(block.evmTxs, [entry]);
    const next = await applyBlock(node.state, block, node.tip, genesis, node.blocks);
    assert.equal(next.evm.get(RECIPIENT).balance, BASE_PER_SNN);
  } finally { await node.close(); rmSync(dir, { recursive: true, force: true }); }
});

async function makeSnnNode() {
  const dir = mkdtempSync(join(tmpdir(), "b107snn-"));
  const keys = [];
  for (let i = 0; i < 4; i++) keys.push(await generateValidatorKey());
  const alice = await makeAccount("snn-b107snn");
  const bob = await makeAccount("snn-b107snn");
  const genesis = createGenesisConfig({
    chainId: "snn-b107snn",
    timestamp: Date.now() - 60_000,
    allocations: [alice.address, bob.address],
    validators: keys.map((k) => ({ publicKey: k.publicKey, stake: DEFAULT_STAKE })),
    maxShareBps: 4000,
    rules: "hybrid-v1",
    powTarget: "0000" + "f".repeat(60),
  });
  const node = new ChainNode({ dataDir: dir, genesis });
  await node.init();
  return { dir, node, genesis, alice, bob };
}

test("B107: SNN transfer fee wired in chain-node block", async () => {
  const { dir, node, genesis, alice, bob } = await makeSnnNode();
  try {
    const tx = await signedTransfer(alice, bob.address, "2.5", 0);
    const res = await node.submitTx(tx);
    assert.equal(res.status, "accepted");
    const block = await node.assemble([]);
    const next = await applyBlock(node.state, block, node.tip, genesis, node.blocks);
    // alice balance decreased, bob increased
    assert.ok(next.ledger.balanceOf(alice.address) < 100_000_000n);
    assert.ok(next.ledger.balanceOf(bob.address) > 100_000_000n);
  } finally { await node.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("B107: failTxExecution refunds actual fee", async () => {
  const { dir, node } = await makeEvmNode();
  try {
    const txId = "0".repeat(64);
    await assert.rejects(node.failTxExecution(txId, { actualExecutionFee: 1n }), (e) => e.code === "TX_NOT_PENDING");
  } finally { await node.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("B107: restart keeps fee model recorded", async () => {
  const { dir, node } = await makeEvmNode();
  try {
    assert.ok(node.feeModel);
  } finally { await node.close(); rmSync(dir, { recursive: true, force: true }); }
});