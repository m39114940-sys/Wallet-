// Piece 25 part B: offline deterministic wallet compatibility conformance.
// Uses fixed validator seeds, fixed EVM keys and fixed timestamps; no network, timers,
// wall-clock values, or external RPC. docs/evm/06-wallet-compatibility-conformance.md
// records the expected result, reason code and open gaps for each input form.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAccessList2930Tx, createFeeMarket1559Tx, createLegacyTx } from "@ethereumjs/tx";
import { Common, Hardfork, Mainnet } from "@ethereumjs/common";
import { RLP } from "@ethereumjs/rlp";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { ChainNode } from "../node/node.js";
import { handleRpc, RPC_ERRORS } from "../node/jsonrpc.js";
import { applyBlock, attachStateRoot, buildBlock, withWork } from "../chain/core.js";
import { receiptsRootOf, logsBloomOfReceipts } from "../chain/receipts.js";
import { INTRINSIC_GAS } from "../evm/transfer.js";
import { createTestnetCommon } from "../evm/engine.js";
import { BASE_PER_SNN, TESTNET_GAS_POLICY } from "../evm/params.js";
import {
  FIXED_GENESIS_TS,
  GAS,
  INITCODE_STORE_AND_LOG,
  KEY1,
  RECIPIENT,
  SENDER,
  TESTNET_ID,
  TOPIC,
  WORD_7,
  ZERO_WORD,
  blockTimestamp,
  bytesFromHex,
  bytesHex,
  certify,
  contractAddressOf,
  makeGenesis,
  raw1559,
  raw2930,
  rawLegacy,
} from "./piece25-evm-fixtures.js";

const ZERO_BLOOM = "0x" + "00".repeat(256);
const quantity = (n) => "0x" + BigInt(n).toString(16);
const dataHex = (value) => (typeof value === "string" && value.startsWith("0x") ? value : "0x" + value);
const bytes = (hex) => Uint8Array.from(Buffer.from(hex.slice(2), "hex"));
const bytesHexLocal = (value) => "0x" + Buffer.from(value).toString("hex");

const rpc = (node, method, params = [], id = 1) => handleRpc(node, { jsonrpc: "2.0", id, method, params });

function checksumAddress(lower) {
  const body = lower.slice(2).toLowerCase();
  const hash = Buffer.from(keccak_256(new TextEncoder().encode(body))).toString("hex");
  let out = "0x";
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    out += /[a-f]/.test(ch) && parseInt(hash[i], 16) >= 8 ? ch.toUpperCase() : ch;
  }
  return out;
}

function expectError(res, code, reason = undefined, messagePattern = null) {
  assert.equal(res.result, undefined, `unexpected result: ${JSON.stringify(res)}`);
  assert.ok(res.error, `expected an error: ${JSON.stringify(res)}`);
  assert.equal(res.error.code, code, JSON.stringify(res.error));
  if (reason === undefined) assert.equal(res.error.data, undefined, `expected no data.reason: ${JSON.stringify(res.error)}`);
  else assert.equal(res.error.data?.reason, reason, JSON.stringify(res.error));
  if (messagePattern !== null) assert.match(res.error.message, messagePattern);
}

function expectNullResult(res) {
  assert.equal(res.error, undefined, JSON.stringify(res.error));
  assert.ok(Object.hasOwn(res, "result"), "result key must be present");
  assert.equal(res.result, null);
}

async function withNode(fn) {
  const dir = mkdtempSync(join(tmpdir(), "snn-p25-wallet-"));
  const genesis = makeGenesis("snn-piece25-wallet");
  const node = new ChainNode({ dataDir: dir, genesis });
  await node.init();
  try {
    await fn({ node, genesis, rpc: (method, params, id) => rpc(node, method, params, id) });
  } finally {
    try { await node.close(); } catch {}
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

async function commitNodeBlock(node, genesis, height) {
  const evmTxs = node.selectEvmTxs();
  assert.ok(evmTxs.length > 0, "block must contain EVM entries");
  const draft = buildBlock({
    height,
    timestamp: blockTimestamp(height),
    prevHash: node.tip.hash,
    txs: [],
    evidence: [],
    evmTxs,
  });
  const sealed = await attachStateRoot(node.state, draft, node.tip, genesis, node.blocks);
  const worked = withWork(sealed, genesis, node.tip, node.blocks);
  const certified = await certify(worked, genesis);
  const next = await applyBlock(node.state, worked, node.tip, genesis, node.blocks);
  await node.commitBlock(certified, next);
  return certified;
}

function mutateLegacy(raw, change) {
  const fields = RLP.decode(bytesFromHex(raw));
  change(fields);
  return bytesHexLocal(RLP.encode(fields));
}

function mutateTyped(raw, change) {
  const fields = RLP.decode(bytesFromHex(raw).subarray(1));
  change(fields);
  return "0x02" + Buffer.from(RLP.encode(fields)).toString("hex");
}

const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

test("wallet conformance: checksummed/lowercase addresses, hex quantity/data encodings and JSON-RPC result shapes", async () => {
  await withNode(async ({ node, rpc: call }) => {
    const checksummed = checksumAddress(SENDER);
    assert.notEqual(checksummed, SENDER, "fixture must exercise EIP-55 mixed case");
    assert.equal(checksummed.toLowerCase(), SENDER);
    const uppercase = SENDER.toUpperCase().replace("0X", "0x");
    const balanceHex = quantity(1000n * BASE_PER_SNN);
    assert.ok(BigInt(balanceHex) > BigInt(Number.MAX_SAFE_INTEGER));

    // Lowercase, uppercase and valid EIP-55 mixed-case addresses are normalized lowercase; outputs are canonical.
    for (const address of [SENDER, checksummed, uppercase]) {
      const res = await call("eth_getBalance", [address, "latest"]);
      assert.equal(res.error, undefined, JSON.stringify(res.error));
      assert.equal(res.result, balanceHex);
      assert.match(res.result, /^0x(0|[1-9a-f][0-9a-f]*)$/);
    }
    const flipIndex = checksummed.slice(2).split("").findIndex((ch) => /[a-f]/i.test(ch));
    const flipChar = checksummed[2 + flipIndex] === checksummed[2 + flipIndex].toLowerCase()
      ? checksummed[2 + flipIndex].toUpperCase()
      : checksummed[2 + flipIndex].toLowerCase();
    const badChecksum = checksummed.slice(0, 2 + flipIndex) + flipChar + checksummed.slice(3 + flipIndex);
    assert.ok(badChecksum !== badChecksum.toLowerCase() && badChecksum !== badChecksum.toUpperCase(), "invalid checksum fixture must stay mixed-case");
    expectError(await call("eth_getBalance", [badChecksum, "latest"]), RPC_ERRORS.INVALID_PARAMS, "BAD_ADDRESS_CHECKSUM");
    assert.equal((await call("eth_getTransactionCount", [checksummed, "latest"])).result, "0x0");
    assert.equal((await call("eth_getTransactionCount", [uppercase, "pending"])).result, "0x0");

    // Zero-length data and uppercase even-length data normalize; huge quantities use BigInt.
    const halfBalance = quantity(500n * BASE_PER_SNN);
    assert.ok(BigInt(halfBalance) > BigInt(Number.MAX_SAFE_INTEGER));
    assert.equal((await call("eth_call", [{ from: checksummed, to: RECIPIENT, data: "0x" }, "latest"])).result, "0x");
    assert.equal((await call("eth_call", [{ from: checksummed, to: RECIPIENT, input: "0x" }, "latest"])).result, "0x");
    assert.equal((await call("eth_call", [{ from: checksummed, to: RECIPIENT, data: "0xAB" }, "latest"])).result, "0x");
    assert.equal((await call("eth_call", [{ from: SENDER, to: RECIPIENT, value: "0x00" }, "latest"])).result, "0x");
    assert.equal((await call("eth_call", [{ from: SENDER, to: SENDER, value: halfBalance }, "latest"])).result, "0x");
    assert.equal((await call("eth_estimateGas", [{ from: checksummed, to: RECIPIENT, value: halfBalance }])).result, "0x5208");

    // Failure-side encodings reject with stable codes where present.
    expectError(await call("eth_call", [{ to: SENDER, data: "0x0" }, "latest"]), RPC_ERRORS.INVALID_PARAMS, "BAD_CALL_DATA");
    expectError(await call("eth_call", [{ to: SENDER, value: "0x" }, "latest"]), RPC_ERRORS.INVALID_PARAMS, "INVALID_HEX_QUANTITY");
    expectError(await call("eth_call", [{ to: SENDER, value: "10" }, "latest"]), RPC_ERRORS.INVALID_PARAMS, "INVALID_HEX_QUANTITY");
    expectError(await call("eth_call", [{ to: SENDER, gas: "0x0" }, "latest"]), RPC_ERRORS.INVALID_PARAMS, "BAD_CALL_GAS");
    expectError(await call("eth_call", [{ to: SENDER, data: "0xAB", input: "0xAC" }, "latest"]), RPC_ERRORS.INVALID_PARAMS, "BAD_CALL_DATA");
    expectError(await call("eth_call", [{ to: SENDER }, "earliest"]), RPC_ERRORS.INVALID_PARAMS, "BAD_BLOCK_TAG");
    expectError(await call("eth_getBalance", [SENDER, "0x0"]), RPC_ERRORS.INVALID_PARAMS, undefined, /only the latest and pending block tags are supported/);

    // Block header result shape: 0x-prefixed hashes, roots and bloom; explicit arrays and quantities.
    const headerRes = await call("eth_getBlockByNumber", ["latest", false]);
    assert.equal(headerRes.error, undefined, JSON.stringify(headerRes.error));
    const header = headerRes.result;
    assert.match(header.hash, /^0x[0-9a-f]{64}$/);
    assert.match(header.parentHash, /^0x[0-9a-f]{64}$/);
    assert.match(header.stateRoot, /^0x[0-9a-f]{64}$/);
    assert.match(header.receiptsRoot, /^0x[0-9a-f]{64}$/);
    assert.match(header.logsBloom, /^0x[0-9a-f]{512}$/);
    assert.match(header.transactionsRoot, /^0x[0-9a-f]{64}$/);
    assert.equal(header.number, "0x0");
    assert.equal(header.gasUsed, "0x0");
    assert.equal(header.gasLimit, quantity(TESTNET_GAS_POLICY.blockGasLimit));
    assert.equal(header.baseFeePerGas, quantity(GAS));
    assert.equal(header.timestamp, quantity(Math.floor(FIXED_GENESIS_TS / 1000)));
    assert.equal(header.miner, "0x" + "00".repeat(20));
    assert.deepEqual(header.uncles, []);
    assert.deepEqual(header.transactions, []);
    assert.equal((await call("eth_getBlockByNumber", ["pending", false])).result.hash, header.hash);
    const leadingZeroBlock = await call("eth_getBlockByNumber", ["0x00", false]);
    assert.equal(leadingZeroBlock.result.hash, header.hash);
    assert.equal(leadingZeroBlock.result.number, "0x0");
    const byUpperHash = await call("eth_getBlockByHash", [header.hash.toUpperCase().replace("0X", "0x"), false]);
    assert.equal(byUpperHash.error, undefined);
    assert.equal(byUpperHash.result.hash, header.hash);
    expectError(await call("eth_getBlockByNumber", ["0x1", false]), RPC_ERRORS.INVALID_PARAMS, "BLOCK_NOT_FOUND");
    expectError(await call("eth_getBlockByHash", ["0x1234", false]), RPC_ERRORS.INVALID_PARAMS, "BAD_BLOCK_HASH");

    // Unknown lookups return an explicit result: null; missing fields are never omitted.
    const unknownHash = "0x" + "00".repeat(32);
    for (const method of ["eth_getBlockByHash", "eth_getTransactionByHash", "eth_getTransactionReceipt"]) {
      expectNullResult(await call(method, [unknownHash, false].slice(0, method === "eth_getBlockByHash" ? 2 : 1)));
    }
    expectError(await call("eth_getTransactionByHash", ["0x1234"]), RPC_ERRORS.INVALID_PARAMS, "BAD_TX_HASH");
    expectError(await call("eth_getTransactionReceipt", ["0x1234"]), RPC_ERRORS.INVALID_PARAMS, "BAD_TX_HASH");

    // EIP-191/EIP-712 message signing is not offered: the node holds no keys and signing is unchanged.
    assert.deepEqual((await call("eth_accounts", [])).result, []);
    for (const method of ["personal_sign", "eth_sign", "eth_signTypedData_v4"]) {
      expectError(await call(method, [SENDER, "0xdeadbeef"]), RPC_ERRORS.METHOD_NOT_FOUND, "METHOD_NOT_FOUND");
    }
    assert.equal(node.evmMempool.size, 0);
  });
});

test("wallet conformance: legacy, EIP-1559, EIP-2930 and creation payloads normalize and receipts are complete", async () => {
  await withNode(async ({ node, genesis, rpc: call }) => {
    const expectedContract = contractAddressOf(SENDER, 3);
    const checksummedContract = checksumAddress(expectedContract);

    const raw0 = rawLegacy({ nonce: 0, to: RECIPIENT, value: 1n, gasLimit: 21_000n });
    const raw0Upper = "0x" + raw0.slice(2).toUpperCase();
    const sent0 = await call("eth_sendRawTransaction", [raw0Upper]);
    assert.equal(sent0.error, undefined, JSON.stringify(sent0.error));
    const hash0 = sent0.result;
    assert.equal(hash0, bytesHex(keccak_256(bytesFromHex(raw0))));

    const pending0 = (await call("eth_getTransactionByHash", [hash0])).result;
    assert.equal(pending0.hash, hash0);
    assert.equal(pending0.type, "0x0");
    assert.equal(pending0.from, SENDER);
    assert.equal(pending0.to, RECIPIENT);
    assert.equal(pending0.nonce, "0x0");
    assert.equal(pending0.value, "0x1");
    assert.equal(pending0.gas, "0x5208");
    assert.equal(pending0.gasPrice, quantity(GAS));
    assert.equal(pending0.input, "0x");
    for (const field of ["blockHash", "blockNumber", "transactionIndex"]) {
      assert.ok(Object.hasOwn(pending0, field), `${field} must be present on pending tx`);
      assert.equal(pending0[field], null, field);
    }
    expectNullResult(await call("eth_getTransactionReceipt", [hash0]));

    const sent1 = await call("eth_sendRawTransaction", [raw1559({ nonce: 1, to: RECIPIENT, value: 2n, gasLimit: 21_000n })]);
    assert.equal(sent1.error, undefined, JSON.stringify(sent1.error));
    const hash1 = sent1.result;
    const pending1 = (await call("eth_getTransactionByHash", [hash1])).result;
    assert.equal(pending1.type, "0x2");
    assert.equal(pending1.chainId, quantity(TESTNET_ID));
    assert.equal(pending1.maxFeePerGas, quantity(GAS));
    assert.equal(pending1.maxPriorityFeePerGas, "0x0");
    assert.deepEqual(pending1.accessList, []);
    assert.equal(pending1.to, RECIPIENT);

    const sent2 = await call("eth_sendRawTransaction", [
      raw2930({
        nonce: 2,
        to: RECIPIENT,
        value: 3n,
        gasLimit: 30_000n,
        accessList: [{ address: RECIPIENT, storageKeys: [ZERO_WORD] }],
      }),
    ]);
    assert.equal(sent2.error, undefined, JSON.stringify(sent2.error));
    const hash2 = sent2.result;
    const pending2 = (await call("eth_getTransactionByHash", [hash2])).result;
    assert.equal(pending2.type, "0x1");
    assert.equal(pending2.chainId, quantity(TESTNET_ID));
    assert.equal(pending2.gasPrice, quantity(GAS));
    assert.deepEqual(pending2.accessList, [{ address: RECIPIENT, storageKeys: [ZERO_WORD] }]);

    const sent3 = await call("eth_sendRawTransaction", [
      rawLegacy({ nonce: 3, to: null, data: INITCODE_STORE_AND_LOG, gasLimit: 600_000n }),
    ]);
    assert.equal(sent3.error, undefined, JSON.stringify(sent3.error));
    const hash3 = sent3.result;
    const pending3 = (await call("eth_getTransactionByHash", [hash3])).result;
    assert.ok(Object.hasOwn(pending3, "to"));
    assert.equal(pending3.to, null);
    assert.equal(pending3.input, INITCODE_STORE_AND_LOG);
    assert.equal(pending3.type, "0x0");
    assert.equal((await call("eth_getTransactionCount", [SENDER, "latest"])).result, "0x0");
    assert.equal((await call("eth_getTransactionCount", [SENDER, "pending"])).result, "0x4");
    assert.equal(node.evmMempool.size, 4);

    const block1 = await commitNodeBlock(node, genesis, 1);
    const hashes = [hash0, hash1, hash2, hash3];
    const receipts = [];
    for (const hash of hashes) {
      const res = await call("eth_getTransactionReceipt", [hash]);
      assert.equal(res.error, undefined, JSON.stringify(res.error));
      assert.ok(res.result, `missing committed receipt for ${hash}`);
      receipts.push(res.result);
    }
    assert.deepEqual(receipts.map((receipt) => receipt.type), ["0x0", "0x2", "0x1", "0x0"]);
    assert.deepEqual(receipts.map((receipt) => receipt.status), ["0x1", "0x1", "0x1", "0x1"]);
    assert.deepEqual(receipts.map((receipt) => receipt.to), [RECIPIENT, RECIPIENT, RECIPIENT, null]);
    for (let i = 0; i < receipts.length; i++) {
      assert.equal(receipts[i].transactionHash, hashes[i]);
      assert.equal(receipts[i].transactionIndex, quantity(i));
      assert.equal(receipts[i].blockNumber, "0x1");
      assert.equal(receipts[i].blockHash, dataHex(block1.hash));
      assert.equal(receipts[i].effectiveGasPrice, quantity(GAS));
      assert.equal(receipts[i].baseFeePerGas, quantity(GAS));
      assert.equal(receipts[i].logsBloom, ZERO_BLOOM);
      assert.deepEqual(receipts[i].logs, []);
      assert.ok(Object.hasOwn(receipts[i], "contractAddress"));
    }
    assert.deepEqual(receipts.slice(0, 3).map((receipt) => receipt.contractAddress), [null, null, null]);
    assert.equal(receipts[3].contractAddress, expectedContract);
    assert.equal(receipts[0].gasUsed, "0x5208");
    assert.equal(receipts[1].gasUsed, "0x5208");
    assert.equal(receipts[2].gasUsed, "0x62d4"); // 21,000 + 2,400 address + 1,900 key
    assert.ok(BigInt(receipts[3].gasUsed) > 53_000n);
    let cumulative = 0n;
    for (const receipt of receipts) {
      cumulative += BigInt(receipt.gasUsed);
      assert.equal(BigInt(receipt.cumulativeGasUsed), cumulative);
    }

    const header1 = (await call("eth_getBlockByNumber", ["0x1", false])).result;
    assert.equal(header1.hash, dataHex(block1.hash));
    assert.equal(header1.stateRoot, dataHex(block1.stateRoot));
    assert.equal(header1.receiptsRoot, receiptsRootOf(receipts));
    assert.equal(header1.logsBloom, logsBloomOfReceipts(receipts));
    assert.equal(BigInt(header1.gasUsed), cumulative);
    assert.deepEqual(header1.transactions, hashes);
    const full1 = (await call("eth_getBlockByNumber", ["0x1", true])).result;
    assert.deepEqual(full1.transactions.map((tx) => tx.hash), hashes);
    assert.equal(full1.transactions[0].blockHash, dataHex(block1.hash));
    assert.equal(full1.transactions[0].blockNumber, "0x1");
    assert.equal(full1.transactions[0].transactionIndex, "0x0");
    assert.equal(full1.transactions[3].to, null);
    const committed0 = (await call("eth_getTransactionByHash", [hash0])).result;
    assert.equal(committed0.blockHash, dataHex(block1.hash));
    assert.equal(committed0.blockNumber, "0x1");
    assert.equal(committed0.transactionIndex, "0x0");

    // Contract call emits a log; filters accept checksummed addresses and uppercase topics.
    const callRaw = raw1559({ nonce: 4, to: expectedContract, data: WORD_7, gasLimit: 300_000n });
    const sentCall = await call("eth_sendRawTransaction", [callRaw]);
    assert.equal(sentCall.error, undefined, JSON.stringify(sentCall.error));
    const callHash = sentCall.result;
    const block2 = await commitNodeBlock(node, genesis, 2);
    const callReceipt = (await call("eth_getTransactionReceipt", [callHash.toUpperCase().replace("0X", "0x")])).result;
    assert.equal(callReceipt.status, "0x1");
    assert.equal(callReceipt.logs.length, 1);
    const log = callReceipt.logs[0];
    assert.equal(log.address, expectedContract);
    assert.deepEqual(log.topics, [TOPIC]);
    assert.equal(log.data, WORD_7);
    assert.equal(log.blockNumber, "0x2");
    assert.equal(log.blockHash, dataHex(block2.hash));
    assert.equal(log.transactionHash, callHash);
    assert.equal(log.transactionIndex, "0x0");
    assert.equal(log.logIndex, "0x0");
    assert.equal(log.removed, false);
    const header2 = (await call("eth_getBlockByNumber", ["0x2", false])).result;
    assert.equal(header2.logsBloom, logsBloomOfReceipts([callReceipt]));
    assert.notEqual(header2.logsBloom, ZERO_BLOOM);
    assert.equal(header2.receiptsRoot, receiptsRootOf([callReceipt]));
    const logsByChecksum = await call("eth_getLogs", [
      { fromBlock: "0x1", toBlock: "latest", address: checksummedContract, topics: [TOPIC.toUpperCase().replace("0X", "0x")] },
    ]);
    assert.equal(logsByChecksum.error, undefined, JSON.stringify(logsByChecksum.error));
    assert.deepEqual(logsByChecksum.result, [log]);
    const logsByLower = await call("eth_getLogs", [{ fromBlock: "0x1", toBlock: "latest", address: [expectedContract.toLowerCase()] }]);
    assert.deepEqual(logsByLower.result, [log]);
    expectError(
      await call("eth_getLogs", [{ fromBlock: "0x1", toBlock: "latest", address: "0x1234" }]),
      RPC_ERRORS.INVALID_PARAMS,
      "BAD_FILTER_ADDRESS",
      /20-byte hex/,
    );
  });
});

test("wallet conformance: failure-side payloads reject with documented codes and never enter the mempool", async () => {
  await withNode(async ({ node, rpc: call }) => {
    const base = {
      nonce: 0n,
      gasPrice: GAS,
      gasLimit: INTRINSIC_GAS,
      to: bytes(RECIPIENT),
      value: 1n,
      data: new Uint8Array(0),
    };
    const validNonce0Raw = rawLegacy({ nonce: 0, to: RECIPIENT, value: 1n, gasLimit: 21_000n });
    const send = (raw) => call("eth_sendRawTransaction", [raw]);

    // Bad legacy chain id (Ethereum mainnet replay).
    const mainnetTx = createLegacyTx(base, { common: new Common({ chain: Mainnet, hardfork: Hardfork.Shanghai }) }).sign(KEY1);
    expectError(await send(bytesHex(mainnetTx.serialize())), RPC_ERRORS.INVALID_PARAMS, "BAD_CHAIN", /cannot be decoded/i);

    // Pre-EIP-155 v=27/28 is rejected with a stable code.
    const unprotected = createLegacyTx(base, { common: new Common({ chain: Mainnet, hardfork: Hardfork.TangerineWhistle }) }).sign(KEY1);
    assert.equal(unprotected.v, 27n);
    expectError(await send(bytesHex(unprotected.serialize())), RPC_ERRORS.INVALID_PARAMS, "UNPROTECTED_SIGNATURE", /EIP-155/i);

    // Wrong legacy v.
    const wrongV = mutateLegacy(validNonce0Raw, (fields) => { fields[6] = Buffer.from([29]); });
    expectError(await send(wrongV), RPC_ERRORS.INVALID_PARAMS, "BAD_SIGNATURE", /cannot be decoded/i);

    // High-s legacy signature (s > secp256k1n/2): admission rejects it as BAD_EVM_TX.
    const highS = mutateLegacy(validNonce0Raw, (fields) => {
      const s = BigInt("0x" + Buffer.from(fields[8]).toString("hex"));
      fields[8] = Buffer.from((SECP256K1_N - s).toString(16).padStart(64, "0"), "hex");
    });
    expectError(await send(highS), RPC_ERRORS.TX_REJECTED, "BAD_EVM_TX", /signature cannot be verified/i);

    // Gas limit below intrinsic.
    expectError(
      await send(rawLegacy({ nonce: 0, to: RECIPIENT, value: 1n, gasLimit: 20_000n })),
      RPC_ERRORS.TX_REJECTED,
      "BAD_EVM_TX",
      /gas limit is below/i,
    );

    // Bad legacy gas price (RPC decode stage).
    const badGasPrice = createLegacyTx({ ...base, gasPrice: GAS + 1n }, { common: createTestnetCommon() }).sign(KEY1);
    expectError(await send(bytesHex(badGasPrice.serialize())), RPC_ERRORS.INVALID_PARAMS, "BAD_GAS_PRICE", /gas price/i);

    // Malformed hex and zero-length raw transaction use BAD_RAW.
    for (const junk of ["0x", "0x0", "0x123", "0xzz", "not-hex", 42, null, undefined]) {
      expectError(await send(junk), RPC_ERRORS.INVALID_PARAMS, "BAD_RAW", /raw transaction must be a 0x-prefixed hex string/);
    }

    // Unsupported transaction type and malformed typed payloads.
    const raw1559Value = raw1559({ nonce: 0, to: RECIPIENT, value: 1n });
    expectError(await send("0x03" + raw1559Value.slice(4)), RPC_ERRORS.INVALID_PARAMS, "BAD_TYPE", /only legacy transactions are supported/);
    expectError(await send("0x02"), RPC_ERRORS.INVALID_PARAMS, "BAD_DECODE", /cannot decode/i);
    expectError(await send(raw1559Value + "00"), RPC_ERRORS.INVALID_PARAMS, "BAD_DECODE", /cannot decode/i);

    // Bad typed chain id (type 0x02 and 0x01).
    const badChain1559 = createFeeMarket1559Tx(
      {
        chainId: 999_999n,
        nonce: 0n,
        maxFeePerGas: GAS,
        maxPriorityFeePerGas: 0n,
        gasLimit: 21_000n,
        to: bytes(RECIPIENT),
        value: 1n,
        data: new Uint8Array(0),
        accessList: [],
      },
      { common: createTestnetCommon(999_999) },
    ).sign(KEY1);
    expectError(await send(bytesHex(badChain1559.serialize())), RPC_ERRORS.INVALID_PARAMS, "BAD_CHAIN", /cannot decode/i);
    const badChain2930 = createAccessList2930Tx(
      {
        chainId: 999_999n,
        nonce: 0n,
        gasPrice: GAS,
        gasLimit: 21_000n,
        to: bytes(RECIPIENT),
        value: 1n,
        data: new Uint8Array(0),
        accessList: [],
      },
      { common: createTestnetCommon(999_999) },
    ).sign(KEY1);
    expectError(await send(bytesHex(badChain2930.serialize())), RPC_ERRORS.INVALID_PARAMS, "BAD_CHAIN", /cannot decode/i);

    // Wrong typed parity and invalid fee ordering.
    const wrongParity = mutateTyped(raw1559Value, (fields) => { fields[9] = Buffer.from([2]); });
    expectError(await send(wrongParity), RPC_ERRORS.INVALID_PARAMS, "BAD_SIGNATURE", /cannot decode/i);
    const flippedParity = mutateTyped(raw1559Value, (fields) => { fields[9] = Buffer.from([0]); });
    expectError(await send(flippedParity), RPC_ERRORS.INVALID_PARAMS, "BAD_SIGNATURE", /cannot decode/i);
    const priorityOverMax = mutateTyped(raw1559Value, (fields) => {
      fields[2] = Buffer.from((GAS + 1n).toString(16).padStart(8, "0"), "hex");
    });
    expectError(await send(priorityOverMax), RPC_ERRORS.INVALID_PARAMS, "BAD_PRIORITY", /cannot decode/i);
    const maxFeeLow = createFeeMarket1559Tx(
      {
        chainId: BigInt(TESTNET_ID),
        nonce: 0n,
        maxFeePerGas: GAS - 1n,
        maxPriorityFeePerGas: 0n,
        gasLimit: 21_000n,
        to: bytes(RECIPIENT),
        value: 1n,
        data: new Uint8Array(0),
        accessList: [],
      },
      { common: createTestnetCommon() },
    ).sign(KEY1);
    expectError(await send(bytesHex(maxFeeLow.serialize())), RPC_ERRORS.INVALID_PARAMS, "BAD_FEE", /max fee too low/i);

    assert.equal(node.evmMempool.size, 0, "rejected payloads must never enter the mempool");

    // Nonce too low: fixture advances confirmed account nonce to 1 without using timers or network.
    // Clear the cached admission shadow state because this fixture edits confirmed state directly.
    node.state.evm.bumpNonce(SENDER);
    node.evmMempoolState = null;
    expectError(await send(validNonce0Raw), RPC_ERRORS.TX_REJECTED, "BAD_EVM_TX", /nonce 0 is lower than the account nonce 1/);
    expectError(
      await send(rawLegacy({ nonce: 5, to: RECIPIENT, value: 1n, gasLimit: 21_000n })),
      RPC_ERRORS.TX_REJECTED,
      "BAD_EVM_TX",
      /nonce 5 is higher than the account nonce 1/,
    );

    // Insufficient balance at admission.
    node.state.evm.setBalance(SENDER, 0n);
    node.evmMempoolState = null;
    expectError(
      await send(rawLegacy({ nonce: 1, to: RECIPIENT, value: 1n, gasLimit: 21_000n })),
      RPC_ERRORS.TX_REJECTED,
      "BAD_EVM_TX",
      /balance is below/i,
    );
    assert.equal(node.evmMempool.size, 0);
  });
});
