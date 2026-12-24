// A node on a stateRootV1 chain accepts signed EVM transfers, includes them in the blocks it proposes, and drops them after commit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode } from "../node/node.js";
import { generateValidatorKey, DEFAULT_STAKE } from "../node/tools.js";
import { applyBlock, attachStateRoot, buildBlock, createGenesisConfig } from "../chain/core.js";
import { BASE_PER_SNN, EVM_CHAIN_IDS } from "../evm/params.js";
import { signTransfer } from "../evm/tx.js";
import { INTRINSIC_GAS } from "../evm/transfer.js";

const KEY1 = new Uint8Array(32);
KEY1[31] = 1;
const KEY1_ADDRESS = "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf";
const RECIPIENT = "0x1111111111111111111111111111111111111111";

function entryFor(nonce = 0, to = RECIPIENT, value = BASE_PER_SNN, gasLimit = INTRINSIC_GAS) {
  const tx = signTransfer({ privateKey: KEY1, nonce, gasLimit, to, value });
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

async function withNode({ stateRoot = true, stateRootVersion = 1, initialBalance = 10n, evmChainId = Number(EVM_CHAIN_IDS.testnet), maxMempoolBytes }, fn) {
  const dir = mkdtempSync(join(tmpdir(), "snn-evm-node-"));
  try {
    const keys = [];
    for (let i = 0; i < 4; i++) keys.push(await generateValidatorKey());
    const genesis = createGenesisConfig({
      chainId: "snn-evm-node",
      timestamp: Date.now() - 60_000,
      allocations: [],
      validators: keys.map((k) => ({ publicKey: k.publicKey, stake: DEFAULT_STAKE })),
      maxShareBps: 4000,
      rules: "hybrid-v1",
      powTarget: "0000" + "f".repeat(60),
      ...(stateRoot
        ? { ...(stateRootVersion === 2 ? { stateRootVersion: 2 } : { stateRootV1: true }), evmChainId, evmAllocations: { [KEY1_ADDRESS]: (initialBalance * BASE_PER_SNN).toString() } }
        : {}),
    });
    const node = new ChainNode({ dataDir: dir, genesis, ...(maxMempoolBytes !== undefined ? { maxMempoolBytes } : {}) });
    await node.init();
    await fn(node, genesis);
  } finally {
    try { await node.close(); } catch {}
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

test("a valid EVM transfer is accepted, then included in the next block and applied by peers", async () => {
  await withNode({}, async (node, genesis) => {
    const entry = entryFor(0);
    const accepted = await node.submitEvmTx(entry);
    assert.equal(accepted.status, "accepted");
    assert.equal(node.evmMempool.size, 1);
    assert.equal(node.evmMempoolBytes, Buffer.byteLength(JSON.stringify(entry), "utf8"));
    assert.equal(node.status().evmMempoolBytes, node.evmMempoolBytes);
    assert.equal(node.status().evmMempoolBytesLimit, 8 * 1024 * 1024);
    const block = await node.assemble([]);
    assert.deepEqual(block.evmTxs, [entry]);
    const next = await applyBlock(node.state, block, node.tip, genesis, node.blocks);
    assert.equal(next.evm.get(RECIPIENT).balance, BASE_PER_SNN);
  });
});

test("a V2 node accepts EVM transfers and commits the complete V2 state root", async () => {
  await withNode({ stateRootVersion: 2 }, async (node, genesis) => {
    const entry = entryFor(0);
    assert.equal((await node.submitEvmTx(entry)).status, "accepted");
    const block = await node.assemble([]);
    assert.deepEqual(block.evmTxs, [entry]);
    assert.equal(typeof block.stateRoot, "string");
    const next = await applyBlock(node.state, block, node.tip, genesis, node.blocks);
    assert.equal(next.evm.get(RECIPIENT).balance, BASE_PER_SNN);
  });
});

test("pending EVM transfers use one shadow-state clone and enforce sequential nonces", async () => {
  await withNode({}, async (node) => {
    const originalClone = node.state.evm.clone.bind(node.state.evm);
    let clones = 0;
    node.state.evm.clone = () => {
      clones++;
      return originalClone();
    };
    await node.submitEvmTx(entryFor(0));
    await node.submitEvmTx(entryFor(1));
    assert.equal(clones, 1, "the confirmed EVM account set is cloned once for the mempool epoch");
    assert.equal(node.evmMempool.size, 2);
    const conflictingNonce = entryFor(1, "0x2222222222222222222222222222222222222222");
    await assert.rejects(node.submitEvmTx(conflictingNonce), (err) => err.code === "BAD_EVM_TX");
    assert.equal(node.evmMempool.size, 2, "a different transaction reusing a pending nonce is not accepted");
    assert.equal(clones, 1, "rejected entries do not trigger another full-state clone");
  });
});

test("the same EVM entry submitted twice is reported as known, not added twice", async () => {
  await withNode({}, async (node) => {
    await node.submitEvmTx(entryFor(0));
    const again = await node.submitEvmTx(entryFor(0));
    assert.equal(again.status, "known");
    assert.equal(node.evmMempool.size, 1);
  });
});

test("an EVM entry with a wrong nonce is refused at submission and never enters the mempool", async () => {
  await withNode({}, async (node) => {
    await assert.rejects(node.submitEvmTx(entryFor(5)), (err) => err.code === "BAD_EVM_TX");
    assert.equal(node.evmMempool.size, 0);
  });
});

test("a node on a chain without stateRootV1 refuses EVM submissions", async () => {
  await withNode({ stateRoot: false }, async (node) => {
    await assert.rejects(node.submitEvmTx(entryFor(0)), (err) => err.code === "EVM_DISABLED");
  });
});

test("after commit the included EVM entry leaves the mempool", async () => {
  await withNode({}, async (node, genesis) => {
    await node.submitEvmTx(entryFor(0));
    const block = await node.assemble([]);
    const next = await applyBlock(node.state, block, node.tip, genesis, node.blocks);
    await node.commitBlock(block, next);
    assert.equal(node.evmMempool.size, 0);
    assert.equal(node.evmMempoolBytes, 0);
  });
});

test("a block with no EVM entries carries no evmTxs field", async () => {
  await withNode({}, async (node) => {
    const block = await node.assemble([]);
    assert.equal(block.evmTxs, undefined);
  });
});

test("producer and validators enforce the cumulative declared EVM block gas limit", async () => {
  await withNode({ initialBalance: 20n }, async (node, genesis) => {
    const entries = Array.from({ length: 11 }, (_, nonce) => entryFor(nonce, RECIPIENT, BASE_PER_SNN, 3_000_000n));
    for (const entry of entries) await node.submitEvmTx(entry);

    const block = await node.assemble([]);
    assert.equal(block.evmTxs.length, 10, "producer includes only entries within the 30M block gas cap");
    assert.equal(block.evmTxs.reduce((sum, entry) => sum + BigInt(entry.gasLimit), 0n), 30_000_000n);
    await assert.doesNotReject(applyBlock(node.state, block, node.tip, genesis, node.blocks));

    const overLimit = buildBlock({
      height: block.height,
      timestamp: block.timestamp,
      prevHash: block.prevHash,
      txs: block.txs,
      evidence: block.evidence,
      evmTxs: entries,
    });
    await assert.rejects(
      attachStateRoot(node.state, overLimit, node.tip, genesis, node.blocks),
      (err) => err.code === "BAD_EVM_TX" && err.message.includes("block cap"),
    );
  });
});


test("Mainnet EVM remains disabled until a Mainnet gas policy is explicitly configured", async () => {
  await withNode({ evmChainId: Number(EVM_CHAIN_IDS.mainnet) }, async (node, genesis) => {
    const entry = entryFor(0);
    await assert.rejects(
      node.submitEvmTx(entry),
      (err) => err.code === "BAD_EVM_TX" && err.message.includes("gas policy is not configured"),
    );

    const block = buildBlock({
      height: node.tip.height + 1,
      timestamp: Math.max(Date.now(), node.tip.timestamp + 1),
      prevHash: node.tip.hash,
      txs: [],
      evmTxs: [entry],
    });
    await assert.rejects(
      attachStateRoot(node.state, block, node.tip, genesis, node.blocks),
      (err) => err.code === "BAD_EVM_TX" && err.message.includes("gas policy is not configured"),
    );
  });

  assert.throws(
    () => signTransfer({
      privateKey: KEY1,
      nonce: 0,
      gasLimit: INTRINSIC_GAS,
      to: RECIPIENT,
      value: BASE_PER_SNN,
      chainId: EVM_CHAIN_IDS.mainnet,
    }),
    { code: "EVM_GAS_POLICY_UNAVAILABLE" },
  );
});


test("EVM mempool enforces its byte budget before mutating the shadow state", async () => {
  await withNode({ maxMempoolBytes: 1 }, async (node) => {
    await assert.rejects(node.submitEvmTx(entryFor(0)), (err) => err.code === "MEMPOOL_BYTES_FULL");
    assert.equal(node.evmMempool.size, 0);
    assert.equal(node.evmMempoolBytes, 0);
    assert.equal(node.evmMempoolState, null);
  });
});
