import { feeGetOps, feeGetSummary, attachFeeModel } from "./fee-model-unified.js";
// Ethereum-style JSON-RPC. It reads node.genesis, node.tip, node.state and node.evmMempool.
// The only write is eth_sendRawTransaction, which adds a checked entry to the EVM mempool through node.addEvmEntry.
// EVM methods answer only on chains with an explicitly selected state-root version.
// Receipts are derived from committed blocks. eth_call and eth_estimateGas simulate plain transfers
// and contract calls/creation on a read-only clone. eth_getLogs reads logs from derived receipts.
import { createLegacyTxFromRLP } from "@ethereumjs/tx";
import { decodeTypedTx } from "../evm/typed-tx.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { createHash } from "node:crypto";
import { TESTNET_GAS_POLICY } from "../evm/params.js";
import { isEvmAddress } from "../evm/accounts.js";
import { applyTransferEntry, INTRINSIC_GAS } from "../evm/transfer.js";
import { createTestnetCommon } from "../evm/engine.js";
import { EvmError } from "../evm/errors.js";
import { simulateEvmCall } from "../evm/execute.js";
import { checkGasLimit } from "../evm/gas.js";
import { evmChainIdOf, hasStateRoot, txId, ECON_MAX_SUPPLY, BLOCK_GAS_LIMIT } from "../chain/core.js";
import { TxReplayGuard } from "./tx-security.js";
import { receiptsOfBlock, receiptsRootOf, logsBloomOfReceipts, transactionsOfBlock } from "../chain/receipts.js";

import { estimateFee } from "./fee-market.js";
import { nextBaseFee } from "../chain/fees.js";
import { parseAmount } from "../js/ledger.js";

const MINING_METRICS_RATE_LIMIT = 60;
const MINING_METRICS_WINDOW_MS = 60_000;
const MINING_METRICS_RATE = new WeakMap();

// Resolve the per-node mining-metrics limit. A positive safe integer in the node config
// overrides the temporary default; anything else keeps the default so a bad config cannot
// disable the limit.
function miningMetricsRateLimit(node) {
  const sources = [node?.testnetConfig, node?.config, node];
  for (const source of sources) {
    if (!source || typeof source !== "object") continue;
    const raw = source.miningMetricsRateLimit
      ?? source?.miningMetrics?.rateLimit
      ?? source?.rateLimits?.snn_miningMetrics;
    if (Number.isSafeInteger(raw) && raw >= 1) return raw;
  }
  return MINING_METRICS_RATE_LIMIT;
}

export const RPC_ERRORS = Object.freeze({
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
  EVM_DISABLED: -32000,
  TX_REJECTED: -32000,
});

// Bad parameters: answered with INVALID_PARAMS.
class RpcParamError extends Error {
  constructor(message, reason = null) { super(message); this.reason = reason; }
}
// A well-formed transaction the node refuses: answered with TX_REJECTED and the reason.
class RpcTxError extends Error {
  constructor(message, reason = null) { super(message); this.reason = reason; }
}

const toHex = (n) => "0x" + BigInt(n).toString(16);
const rpcError = (id, code, message, reason = null) => ({
  jsonrpc: "2.0",
  id: id ?? null,
  error: { code, message, ...(reason === null ? {} : { data: { reason } }) },
});
const evmEnabled = (node) => hasStateRoot(node.genesis);
const chainIdOf = (node) => evmChainIdOf(node.genesis);
const MAYBE_ASYNC_METHODS = new Set(["eth_sendRawTransaction", "eth_call", "eth_estimateGas"]);
const MAX_GETLOGS_RESULTS = 1000;
const MAX_GETLOGS_RANGE = 10_000;
const MAX_FILTER_ADDRESSES = 10;
const MAX_TOPIC_OPTIONS = 10;
const HEX_DATA = /^0x([0-9a-fA-F]{2})*$/;
const ZERO_ADDRESS = "0x" + "00".repeat(20);

// "latest" is the confirmed state. "pending" also counts the EVM entries waiting in the mempool.
// Other block numbers would need history, which the node does not keep as state.
const BLOCK_TAGS = ["latest", "pending"];
const MAX_RPC_BATCH_SIZE = 100;
const UNSUPPORTED_SIGNING_METHODS = new Set([
  "personal_sign", "eth_sign", "eth_signTypedData", "eth_signTypedData_v3", "eth_signTypedData_v4",
]);

function evmView(node, params, index) {
  const tag = params?.[index] ?? "latest";
  if (!BLOCK_TAGS.includes(tag)) throw new RpcParamError("only the latest and pending block tags are supported");
  if (tag === "latest") return node.state.evm;
  // ChainNode maintains this shadow state incrementally as entries enter the mempool and
  // rebuilds it after commits/adoption. Reusing it avoids cloning the full account set for
  // every pending query. The fallback preserves compatibility with lightweight RPC adapters
  // that expose a mempool Map but do not implement ChainNode's shadow-state cache.
  if (node.evmMempoolState !== undefined && node.evmMempoolState !== null) return node.evmMempoolState;
  if (!node.evmMempool || node.evmMempool.size === 0) return node.state.evm;
  const view = node.state.evm.clone();
  const chainId = chainIdOf(node);
  for (const entry of node.evmMempool.values()) {
    try {
      applyTransferEntry(view, entry, chainId);
    } catch {
      // Ignore entries that do not apply after earlier pending entries.
    }
  }
  return view;
}

function checksumBody(lower) {
  const hash = Buffer.from(keccak_256(Buffer.from(lower, "ascii"))).toString("hex");
  let out = "";
  for (let i = 0; i < lower.length; i++) {
    const ch = lower[i];
    out += /[a-f]/.test(ch) && parseInt(hash[i], 16) >= 8 ? ch.toUpperCase() : ch;
  }
  return out;
}

// 0x followed by 40 hex digits. Lowercase and uppercase inputs are accepted as before.
// A mixed-case input must match its EIP-55 checksum; invalid mixed-case is rejected.
function addressOf(raw, invalidReason = null) {
  const address = typeof raw === "string" ? raw.toLowerCase() : "";
  if (!isEvmAddress(address)) throw new RpcParamError("address must be a 0x-prefixed 20-byte hex string", invalidReason);
  const body = raw.slice(2);
  if (body !== body.toLowerCase() && body !== body.toUpperCase() && body !== checksumBody(address.slice(2))) {
    throw new RpcParamError("address checksum is invalid", "BAD_ADDRESS_CHECKSUM");
  }
  return address;
}

const addressParam = (params) => addressOf(params?.[0]);

const HEX_QUANTITY = /^0x[0-9a-fA-F]+$/;
const quantityOf = (raw) => {
  if (typeof raw !== "string" || !HEX_QUANTITY.test(raw)) throw new RpcParamError("value must be a 0x-prefixed hex quantity", "INVALID_HEX_QUANTITY");
  return BigInt(raw);
};

function dataOf(raw) {
  if (raw === undefined || raw === null || raw === "") return "0x";
  if (typeof raw !== "string" || !HEX_DATA.test(raw)) throw new RpcParamError("data must be 0x-prefixed even-length hex", "BAD_CALL_DATA");
  return raw.toLowerCase();
}

// Parses the call object shared by eth_call and eth_estimateGas. Creation is `to` missing/null.
function parseCallParams(params, { requireLatestTag }) {
  const tag = params?.[1];
  if (requireLatestTag && tag !== undefined && tag !== "latest") {
    throw new RpcParamError("only the latest block tag is supported", "BAD_BLOCK_TAG");
  }
  if (!requireLatestTag && tag !== undefined && tag !== "latest" && tag !== "pending") {
    throw new RpcParamError("only the latest or pending block tag is supported", "BAD_BLOCK_TAG");
  }
  const call = params?.[0];
  if (call === null || typeof call !== "object" || Array.isArray(call)) throw new RpcParamError("transaction object expected", "BAD_CALL_OBJECT");
  const to = call.to === undefined || call.to === null ? null : addressOf(call.to);
  const from = call.from === undefined ? null : addressOf(call.from);
  const value = call.value === undefined ? 0n : quantityOf(call.value);
  if (call.data !== undefined && call.input !== undefined && dataOf(call.data) !== dataOf(call.input)) {
    throw new RpcParamError("data and input must match when both are given", "BAD_CALL_DATA");
  }
  const data = dataOf(call.data ?? call.input);
  if (call.accessList !== undefined && (!Array.isArray(call.accessList) || call.accessList.length > 0)) {
    throw new RpcParamError("accessList is not supported in eth_call or eth_estimateGas", "BAD_ACCESS_LIST");
  }
  if (call.gas !== undefined && call.gasLimit !== undefined) throw new RpcParamError("give gas or gasLimit, not both", "BAD_CALL_GAS");
  const rawGas = call.gas ?? call.gasLimit;
  let gas = TESTNET_GAS_POLICY.maxGasLimitPerTx;
  if (rawGas !== undefined) {
    gas = quantityOf(rawGas);
    if (gas <= 0n) throw new RpcParamError("gas must be a positive quantity", "BAD_CALL_GAS");
    try {
      checkGasLimit(gas, TESTNET_GAS_POLICY);
    } catch (err) {
      if (err instanceof EvmError) throw new RpcParamError(err.message, err.code);
      throw err;
    }
  }
  return { from, to, value, data, gas };
}

// A plain value transfer stays on the exact synchronous path (21,000 gas, no calldata, no contract code).
const isPlainCall = (node, call) => call.to !== null && call.data === "0x" && node.state.evm.codeOf(call.to) === "0x";

// With a sender given, the confirmed balance must cover value plus the fixed fee.
function checkPlainCallBalance(node, call) {
  if (call.from === null) return;
  const fee = INTRINSIC_GAS * TESTNET_GAS_POLICY.gasPriceBase;
  if (node.state.evm.get(call.from).balance < call.value + fee) {
    throw new RpcTxError("insufficient funds for value plus fee", "INSUFFICIENT_BALANCE");
  }
}

// Read-only simulation on a clone of the confirmed EVM state. Never changes nonce or balance.
async function simulateCall(node, call) {
  if (call.from === null && call.value > 0n) {
    throw new RpcParamError("from is required when value is non-zero", "FROM_REQUIRED");
  }
  const from = call.from ?? ZERO_ADDRESS;
  if (node.state.evm.get(from).balance < call.value) {
    throw new RpcTxError("insufficient funds for value", "INSUFFICIENT_BALANCE");
  }
  let result;
  try {
    result = await simulateEvmCall(node.state.evm, {
      from,
      to: call.to,
      value: call.value,
      data: call.data,
      gasLimit: call.gas,
      chainId: chainIdOf(node),
    });
  } catch (err) {
    if (err instanceof EvmError) throw new RpcTxError(err.message, err.code);
    throw new RpcTxError(err?.message ?? "simulation failed", "EVM_SIMULATION_FAILED");
  }
  if (!result.success) {
    const error = result.error ?? "execution failed";
    const reason = error === "revert" ? "EVM_REVERT" : error === "out of gas" ? "EVM_OUT_OF_GAS" : "EVM_EXECUTION_FAILED";
    throw new RpcTxError(`execution failed: ${error}`, reason);
  }
  return result;
}

function topicOf(raw) {
  if (typeof raw !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(raw)) {
    throw new RpcParamError("topic must be a 32-byte 0x-prefixed hex string", "BAD_FILTER_TOPIC");
  }
  return raw.toLowerCase();
}

// Reads event logs from receipts derived from committed blocks.
function logsForFilter(node, params) {
  const filter = params?.[0];
  if (filter === undefined || filter === null || typeof filter !== "object" || Array.isArray(filter)) {
    throw new RpcParamError("filter object expected", "BAD_FILTER");
  }
  const allowed = new Set(["fromBlock", "toBlock", "address", "topics"]);
  for (const key of Object.keys(filter)) {
    if (!allowed.has(key)) throw new RpcParamError(`unsupported filter field: ${key}`, "BAD_FILTER_FIELD");
  }
  if (!Array.isArray(node.blocks) || node.blocks.length === 0) return [];
  const tipHeight = node.tip?.height ?? node.blocks.length - 1;
  const bound = (raw, fallback) => {
    if (raw === undefined || raw === null) return fallback;
    if (raw === "latest" || raw === "pending") return tipHeight;
    if (raw === "earliest") return 0;
    if (typeof raw === "string" && HEX_QUANTITY.test(raw)) {
      const value = BigInt(raw);
      if (value >= 0n && value <= BigInt(tipHeight)) return Number(value);
    }
    throw new RpcParamError("block bound must be earliest, latest, pending or a retained block number", "BAD_FILTER_BLOCK");
  };
  const from = bound(filter.fromBlock, tipHeight);
  const to = bound(filter.toBlock, tipHeight);
  if (from > to) return [];
  if (to - from + 1 > MAX_GETLOGS_RANGE) {
    throw new RpcParamError("block range exceeds the log query limit", "FILTER_RANGE_TOO_LARGE");
  }
  let addresses = null;
  if (filter.address !== undefined) {
    const raw = Array.isArray(filter.address) ? filter.address : [filter.address];
    if (raw.length === 0 || raw.length > MAX_FILTER_ADDRESSES) {
      throw new RpcParamError("address filter needs between 1 and 10 addresses", "BAD_FILTER_ADDRESS");
    }
    addresses = new Set(raw.map((entry) => addressOf(entry, "BAD_FILTER_ADDRESS")));
  }
  let topics = null;
  if (filter.topics !== undefined) {
    if (!Array.isArray(filter.topics) || filter.topics.length > 4) {
      throw new RpcParamError("topics filter must be an array of at most 4 positions", "BAD_FILTER_TOPICS");
    }
    topics = filter.topics.map((entry) => {
      if (entry === null) return null;
      if (Array.isArray(entry)) {
        if (entry.length === 0 || entry.length > MAX_TOPIC_OPTIONS) {
          throw new RpcParamError("topic option list needs between 1 and 10 topics", "BAD_FILTER_TOPICS");
        }
        return entry.map(topicOf);
      }
      return topicOf(entry);
    });
  }
  if (typeof node.syncReceiptIndex === "function") node.syncReceiptIndex();
  const out = [];
  for (let height = from; height <= to; height++) {
    const block = node.blocks[height];
    if (!block) continue;
    const results = node.evmResultsByHash?.get(block.hash) ?? null;
    for (const { receipt } of receiptsOfBlock(block, results)) {
      for (const log of receipt.logs ?? []) {
        if (addresses !== null && !addresses.has(log.address.toLowerCase())) continue;
        let match = true;
        if (topics !== null) {
          for (let i = 0; i < topics.length; i++) {
            const want = topics[i];
            if (want === null) continue;
            const have = log.topics[i]?.toLowerCase();
            if (have === undefined || (Array.isArray(want) ? !want.includes(have) : want !== have)) {
              match = false;
              break;
            }
          }
        }
        if (!match) continue;
        out.push({ ...log });
        if (out.length > MAX_GETLOGS_RESULTS) {
          throw new RpcParamError("log query result exceeds the node limit; narrow the filter", "FILTER_RESULT_TOO_LARGE");
        }
      }
    }
  }
  return out;
}

const RAW_HEX = /^0x([0-9a-fA-F]{2})+$/;

// Decodes one signed legacy transfer using this node's configured EVM chain ID.
function entryFromRawTx(raw, chainId) {
  if (typeof raw !== "string" || !RAW_HEX.test(raw)) {
    throw new RpcParamError("raw transaction must be a 0x-prefixed hex string", "BAD_RAW");
  }
  const bytes = Uint8Array.from(Buffer.from(raw.slice(2), "hex"));
  // Typed transactions: EIP-2930 (0x01) and EIP-1559 (0x02).
  if (bytes[0] === 0x01 || bytes[0] === 0x02) {
    try {
      const { entry, hash } = decodeTypedTx(raw, chainId);
      return { entry, hash };
    } catch (err) {
      throw new RpcParamError(err && err.message ? err.message : "transaction cannot be decoded", err?.code ?? "BAD_DECODE");
    }
  }
  if (bytes[0] < 0xc0) throw new RpcParamError("only legacy transactions are supported", "BAD_TYPE");
  let tx;
  try {
    tx = createLegacyTxFromRLP(bytes, { common: createTestnetCommon(chainId) });
  } catch (err) {
    const message = err && typeof err.message === "string" ? err.message : "";
    if (/Incompatible EIP155-based V|not matching the derived chain ID/i.test(message)) {
      throw new RpcParamError("transaction cannot be decoded", "BAD_CHAIN");
    }
    if (/Legacy txs need either v = 27\/28 or v >= 37|v cannot have leading zeroes/i.test(message)) {
      throw new RpcParamError("transaction cannot be decoded", "BAD_SIGNATURE");
    }
    throw new RpcParamError("transaction cannot be decoded", "BAD_DECODE");
  }
  if (tx.gasPrice !== TESTNET_GAS_POLICY.gasPriceBase) throw new RpcParamError("gas price must equal the Testnet gas price", "BAD_GAS_PRICE");
  if (tx.v === undefined || tx.r === undefined || tx.s === undefined) throw new RpcParamError("transaction is not signed", "UNSIGNED_TX");
  // v = 27/28 is a pre-EIP-155 signature with no chain id: valid on every chain, so a
  // transaction signed for any other network by the same key could be replayed here.
  if (tx.v === 27n || tx.v === 28n) throw new RpcParamError("transaction must be EIP-155 replay-protected", "UNPROTECTED_SIGNATURE");
  const data = tx.data && tx.data.length > 0 ? "0x" + Buffer.from(tx.data).toString("hex") : "0x";
  const entry = {
    nonce: tx.nonce.toString(),
    gasLimit: tx.gasLimit.toString(),
    to: tx.to === undefined || tx.to === null ? null : tx.to.toString().toLowerCase(),
    value: tx.value.toString(),
    v: tx.v.toString(),
    r: tx.r.toString(),
    s: tx.s.toString(),
    ...(data === "0x" ? {} : { data }),
  };
  return { entry, hash: "0x" + Buffer.from(keccak_256(bytes)).toString("hex") };
}

// Block hashes and Merkle roots are stored as bare hex; JSON-RPC data fields carry the 0x prefix.
const dataHex = (value) => (typeof value === "string" && value.startsWith("0x") ? value : "0x" + value);
const ZERO32 = "0x" + "00".repeat(32);
const ZERO20 = "0x" + "00".repeat(20);
const TWO_256 = 1n << 256n;

// The node keeps the whole chain in memory, so any retained height can be answered. "pending" has no
// separate candidate block: it reports the tip, exactly as eth_blockNumber does.
function blockAt(node, tag) {
  if (tag === undefined || tag === "latest" || tag === "pending") return node.tip;
  if (!Array.isArray(node.blocks) || node.blocks.length === 0) {
    throw new RpcParamError("block history is not available on this node", "BLOCK_NOT_FOUND");
  }
  if (tag === "earliest") return node.blocks[0];
  if (typeof tag !== "string" || !HEX_QUANTITY.test(tag)) {
    throw new RpcParamError("only latest, pending, earliest or a retained block number is supported", "BAD_BLOCK_TAG");
  }
  const requested = Number(BigInt(tag));
  if (!Number.isSafeInteger(requested) || requested < 0 || requested > node.tip.height || requested >= node.blocks.length) {
    throw new RpcParamError("block not found", "BLOCK_NOT_FOUND");
  }
  return node.blocks[requested];
}

function blockHashParam(raw) {
  if (typeof raw !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(raw)) {
    throw new RpcParamError("block hash must be 32 bytes of 0x-prefixed hex", "BAD_BLOCK_HASH");
  }
  return raw.toLowerCase();
}

function fullTxFlag(raw) {
  if (raw === undefined) return false;
  if (typeof raw !== "boolean") {
    throw new RpcParamError("full transaction flag must be a boolean", "BAD_BLOCK_FULL");
  }
  return raw;
}

function txIndexParam(raw) {
  if (typeof raw !== "string" || !HEX_QUANTITY.test(raw)) {
    throw new RpcParamError("transaction index must be a 0x-prefixed hex quantity", "INVALID_TX_INDEX");
  }
  const value = BigInt(raw);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RpcParamError("transaction index is out of range", "INVALID_TX_INDEX");
  }
  return Number(value);
}

function blockByHash(node, hash) {
  if (!Array.isArray(node.blocks)) return null;
  for (const block of node.blocks) {
    if (dataHex(block.hash).toLowerCase() === hash) return block;
  }
  return null;
}

// Native SNN transactions are not Ethereum transactions. They are returned in full block views
// with their native SNN from/to values and kind marker, never with a fabricated 0x address.
function nativeTransactionView(block, tx, index) {
  let value = "0x0";
  try {
    value = toHex(parseAmount(tx.amount ?? tx.units ?? "0"));
  } catch {
    value = "0x0";
  }
  const view = {
    hash: dataHex(txId(tx)),
    blockHash: dataHex(block.hash),
    blockNumber: toHex(block.height),
    transactionIndex: toHex(index),
    from: tx.from ?? null,
    to: tx.to ?? null,
    value,
    nonce: Number.isSafeInteger(tx.nonce) ? toHex(tx.nonce) : "0x0",
    gas: "0x0",
    gasPrice: "0x0",
    input: "0x",
    type: "0x0",
    kind: "snn-native",
  };
  if (tx.type !== undefined) view.nativeType = String(tx.type);
  return view;
}

function blockTransactionAt(block, index) {
  if (!Number.isSafeInteger(index) || index < 0) return null;
  const nativeCount = Array.isArray(block.txs) ? block.txs.length : 0;
  const evmPairs = transactionsOfBlock(block);
  const total = nativeCount + evmPairs.length;
  if (index >= total) return null;
  if (index < nativeCount) return nativeTransactionView(block, block.txs[index], index);
  return evmPairs[index - nativeCount].transaction;
}

// Gas the committed block actually used. Receipts are derived from the block and its execution
// results (kept in memory by the node), so nothing is stored twice in the block.
function gasUsedOf(block, node = null) {
  if (!Array.isArray(block.evmTxs) || block.evmTxs.length === 0) return 0n;
  const results = node?.evmResultsByHash?.get(block.hash) ?? null;
  let total = 0n;
  for (const { receipt } of receiptsOfBlock(block, results)) total += BigInt(receipt?.gasUsed ?? 0);
  return total;
}

// Ethereum-shaped header for wallets. Fields this chain has no equivalent for (uncles, logs bloom,
// receipts root, miner) are returned as their empty value instead of a fabricated one.
// baseFeePerGas is the base fee the block really carries. A chain that does not use a dynamic fee
// carries none, and then the fixed Testnet gas price is reported, so a 1559 wallet charges exactly
// what this node charges.
// Full transaction objects are refused by the caller, not approximated here.
function baseFeeOf(block) {
  return block?.baseFeePerGas !== undefined ? BigInt(block.baseFeePerGas) : TESTNET_GAS_POLICY.gasPriceBase;
}

function blockView(block, node = null, fullTransactions = false) {
  const target = block.work ? BigInt("0x" + block.work.target) : null;
  const results = node?.evmResultsByHash?.get(block.hash) ?? null;
  const receiptPairs = receiptsOfBlock(block, results);
  const receipts = receiptPairs.map((item) => item.receipt);
  let gasUsed = 0n;
  for (const receipt of receipts) gasUsed += BigInt(receipt.gasUsed ?? 0);
  const evmPairs = transactionsOfBlock(block);
  const transactions = fullTransactions
    ? [
        ...block.txs.map((tx, index) => nativeTransactionView(block, tx, index)),
        ...evmPairs.map((item) => item.transaction),
      ]
    : [
        ...block.txs.map((tx) => dataHex(txId(tx))),
        ...evmPairs.map((item) => dataHex(item.hash)),
      ];
  return {
    number: toHex(block.height),
    hash: dataHex(block.hash),
    parentHash: dataHex(block.prevHash),
    nonce: block.work ? toHex(block.work.nonce) : "0x0",
    sha3Uncles: ZERO32,
    logsBloom: logsBloomOfReceipts(receipts),
    transactionsRoot: dataHex(block.merkleRoot),
    stateRoot: block.stateRoot ? dataHex(block.stateRoot) : ZERO32,
    receiptsRoot: receiptsRootOf(receipts),
    miner: ZERO20,
    difficulty: target === null ? "0x0" : toHex(TWO_256 / target),
    extraData: "0x",
    gasLimit: toHex(TESTNET_GAS_POLICY.blockGasLimit),
    gasUsed: toHex(gasUsed),
    baseFeePerGas: toHex(baseFeeOf(block)),
    timestamp: toHex(Math.floor(block.timestamp / 1000)),
    transactions,
    uncles: [],
  };
}

const MAX_FEE_HISTORY_BLOCKS = 1024;

// Reward is the gas-weighted lowest effective priority fee needed for each requested percentile.
function rewardForBlock(block, node, percentiles) {
  const results = node?.evmResultsByHash?.get(block.hash) ?? null;
  const pairs = receiptsOfBlock(block, results).map(({ receipt }) => {
    const effective = BigInt(receipt.effectiveGasPrice);
    const base = BigInt(receipt.baseFeePerGas);
    return { gasUsed: BigInt(receipt.gasUsed), tip: effective > base ? effective - base : 0n };
  });
  pairs.sort((a, b) => (a.tip < b.tip ? -1 : a.tip > b.tip ? 1 : 0));
  const totalGas = pairs.reduce((sum, item) => sum + item.gasUsed, 0n);
  return percentiles.map((percentile) => {
    if (totalGas === 0n) return "0x0";
    const target = BigInt(Math.max(1, Math.ceil((percentile / 100) * Number(totalGas))));
    let cumulative = 0n;
    for (const item of pairs) {
      cumulative += item.gasUsed;
      if (cumulative >= target) return toHex(item.tip);
    }
    return toHex(pairs.length === 0 ? 0n : pairs[pairs.length - 1].tip);
  });
}

function feeHistory(node, params) {
  const rawCount = params?.[0];
  if (typeof rawCount !== "string" || !HEX_QUANTITY.test(rawCount)) {
    throw new RpcParamError("blockCount must be a 0x-prefixed hex quantity", "BAD_FEE_HISTORY_COUNT");
  }
  const countBig = BigInt(rawCount);
  if (countBig < 1n) throw new RpcParamError("blockCount must be positive", "BAD_FEE_HISTORY_COUNT");
  if (countBig > BigInt(MAX_FEE_HISTORY_BLOCKS)) {
    throw new RpcParamError("blockCount exceeds the fee history limit", "FEE_HISTORY_RANGE_TOO_LARGE");
  }
  if (!Array.isArray(node.blocks) || node.blocks.length === 0) {
    throw new RpcParamError("block history is not available on this node", "BAD_FEE_HISTORY_BLOCK");
  }
  const tipHeight = Math.min(node.tip?.height ?? node.blocks.length - 1, node.blocks.length - 1);
  const rawNewest = params?.[1];
  let newest;
  if (rawNewest === "latest" || rawNewest === "pending") newest = tipHeight;
  else if (rawNewest === "earliest") newest = 0;
  else if (typeof rawNewest === "string" && HEX_QUANTITY.test(rawNewest)) {
    const requested = BigInt(rawNewest);
    if (requested > BigInt(tipHeight)) throw new RpcParamError("newest block is beyond the chain tip", "BAD_FEE_HISTORY_BLOCK");
    newest = Number(requested);
  } else {
    throw new RpcParamError("newestBlock must be earliest, latest, pending or a retained block number", "BAD_FEE_HISTORY_BLOCK");
  }
  const rawPercentiles = params?.[2];
  let percentiles = null;
  if (rawPercentiles !== undefined) {
    if (!Array.isArray(rawPercentiles)) {
      throw new RpcParamError("rewardPercentiles must be an array", "BAD_FEE_HISTORY_PERCENTILE");
    }
    let previous = -Infinity;
    for (const percentile of rawPercentiles) {
      if (typeof percentile !== "number" || !Number.isFinite(percentile) || percentile < 0 || percentile > 100 || percentile < previous) {
        throw new RpcParamError("rewardPercentiles must be increasing numbers between 0 and 100", "BAD_FEE_HISTORY_PERCENTILE");
      }
      previous = percentile;
    }
    percentiles = rawPercentiles;
  }
  const oldest = Math.max(0, newest - Number(countBig) + 1);
  const baseFeePerGas = [];
  const gasUsedRatio = [];
  const reward = [];
  for (let height = oldest; height <= newest; height++) {
    const block = node.blocks[height];
    const baseFee = baseFeeOf(block);
    const gasUsed = gasUsedOf(block, node);
    baseFeePerGas.push(toHex(baseFee));
    gasUsedRatio.push(Number(gasUsed) / Number(TESTNET_GAS_POLICY.blockGasLimit));
    if (percentiles !== null) reward.push(rewardForBlock(block, node, percentiles));
    if (height === newest) {
      const parentGasUsed = BigInt(block.evmTxs?.length ?? 0) * INTRINSIC_GAS;
      baseFeePerGas.push(toHex(nextBaseFee({ parentBaseFee: baseFee, parentGasUsed, gasLimit: BLOCK_GAS_LIMIT })));
    }
  }
  const out = { oldestBlock: toHex(oldest), baseFeePerGas, gasUsedRatio };
  if (percentiles !== null) out.reward = reward;
  return out;
}

const METHODS = {
  web3_clientVersion: { needsEvm: false, run: () => "SNN-EVM/0.1" },
  "economy.getSupply": {
    needsEvm: false,
    run: (node) => {
      const total = node.state.ledger.totalBalance([]);
      return { supply: total.toString(), maxSupply: ECON_MAX_SUPPLY.toString(), budgetUsed: "0", remaining: (ECON_MAX_SUPPLY - total).toString() };
    },
  },
  "p2p.stats": {
    needsEvm: false,
    run: (node) => node.p2pStats(),
  },
  "tx.estimateFee": {
    needsEvm: false,
    run: (node) => node.feeMarket.estimateFee(Array.from(node.mempool?.values?.() ?? [])),
  },
  "fee.getOps": {
    needsEvm: false,
    run: (node) => { attachFeeModel(node); return feeGetOps(node); },
  },
  "fee.getSummary": {
    needsEvm: false,
    run: (node) => { attachFeeModel(node); return feeGetSummary(node); },
  },
  net_version: { needsEvm: true, run: (node) => chainIdOf(node).toString() },
  eth_chainId: { needsEvm: true, run: (node) => toHex(chainIdOf(node)) },
  eth_blockNumber: { needsEvm: true, run: (node) => toHex(node.tip.height) },
  // Wallets call these before a send. The node holds no accounts, no contract code exists, and it is
  // never "syncing" in the Ethereum sense: startup replays a bounded local history before serving.
  eth_accounts: { needsEvm: false, run: () => [] },
  eth_syncing: { needsEvm: false, run: () => false },
  eth_getCode: {
    needsEvm: true,
    run: (node, params) => {
      const address = addressParam(params);
      return evmView(node, params, 1).codeOf(address);
    },
  },
  eth_getBlockByNumber: {
    needsEvm: true,
    run: (node, params) => blockView(blockAt(node, params?.[0]), node, fullTxFlag(params?.[1])),
  },
  eth_getBlockByHash: {
    needsEvm: true,
    run: (node, params) => {
      const hash = blockHashParam(params?.[0]);
      const full = fullTxFlag(params?.[1]);
      const block = blockByHash(node, hash);
      return block === null ? null : blockView(block, node, full);
    },
  },
  eth_getTransactionByBlockHashAndIndex: {
    needsEvm: true,
    run: (node, params) => {
      const hash = blockHashParam(params?.[0]);
      const index = txIndexParam(params?.[1]);
      const block = blockByHash(node, hash);
      return block === null ? null : blockTransactionAt(block, index);
    },
  },
  eth_getTransactionByBlockNumberAndIndex: {
    needsEvm: true,
    run: (node, params) => blockTransactionAt(blockAt(node, params?.[0]), txIndexParam(params?.[1])),
  },
  eth_feeHistory: {
    needsEvm: true,
    run: (node, params) => feeHistory(node, params),
  },
  eth_maxPriorityFeePerGas: {
    needsEvm: true,
    run: (node, params) => {
      if (params !== undefined && params.length > 0) {
        throw new RpcParamError("eth_maxPriorityFeePerGas takes no parameters", "BAD_MAX_PRIORITY_PARAMS");
      }
      return "0x0";
    },
  },
  eth_gasPrice: { needsEvm: true, run: (node) => toHex(baseFeeOf(node.tip)) },
  eth_estimateGas: {
    needsEvm: true,
    run: (node, params) => {
      const call = parseCallParams(params, { requireLatestTag: false });
      if (isPlainCall(node, call)) {
        checkPlainCallBalance(node, call);
        return toHex(INTRINSIC_GAS);
      }
      return simulateCall(node, call).then((result) => toHex(result.gasRequired));
    },
  },
  // Simulates a call or creation on a read-only clone. Plain transfer returns "0x"; contract calls return the return data.
  eth_call: {
    needsEvm: true,
    run: (node, params) => {
      const call = parseCallParams(params, { requireLatestTag: true });
      if (isPlainCall(node, call)) {
        checkPlainCallBalance(node, call);
        return "0x";
      }
      return simulateCall(node, call).then((result) => result.returnValue ?? "0x");
    },
  },
  eth_getLogs: { needsEvm: true, run: (node, params) => logsForFilter(node, params) },
  eth_getTransactionReceipt: {
    needsEvm: true,
    run: (node, params) => {
      const hash = params?.[0];
      if (typeof hash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(hash)) {
        throw new RpcParamError("transaction hash must be 32 bytes of 0x-prefixed hex", "BAD_TX_HASH");
      }
      return node.evmReceipt(hash.toLowerCase());
    },
  },
  // Transaction object for a hash: from a committed block, or from the mempool with mined fields null.
  // null for an unknown hash, exactly as eth_getTransactionReceipt answers.
  eth_getTransactionByHash: {
    needsEvm: true,
    run: (node, params) => {
      const hash = params?.[0];
      if (typeof hash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(hash)) {
        throw new RpcParamError("transaction hash must be 32 bytes of 0x-prefixed hex", "BAD_TX_HASH");
      }
      return node.evmTransaction(hash.toLowerCase());
    },
  },
  eth_getBalance: { needsEvm: true, run: (node, params) => toHex(evmView(node, params, 1).get(addressParam(params)).balance) },
  eth_getTransactionCount: { needsEvm: true, run: (node, params) => toHex(evmView(node, params, 1).get(addressParam(params)).nonce) },
  eth_sendRawTransaction: {
    needsEvm: true,
    run: (node, params) => {
      const { entry, hash } = entryFromRawTx(params?.[0], chainIdOf(node));
      const reject = (err) => { throw new RpcTxError(err?.message ?? "transaction rejected", err?.code ?? null); };
      try {
        const accepted = node.addEvmEntry(entry);
        if (accepted && typeof accepted.then === "function") return accepted.then(() => hash, reject);
      } catch (err) {
        reject(err);
      }
      return hash;
    },
  },
  "p2p.stats": {
    needsEvm: false,
    run: (node) => {
      if (typeof node.p2pStats === "function") return node.p2pStats();
      const dist = node.miningDistributor;
      return {
        peers: dist ? dist.stats().peers : (node.p2p?.peers?.size ?? 0),
        rejected: dist ? dist.stats().rejected : (node.p2pRejected ?? 0),
        blocked: dist ? dist.stats().blockedPeers : 0,
        limits: { maxMessageBytes: 1000000, maxConnections: 100 },
      };
    },
  },
  "tx.estimateFee": {
    needsEvm: false,
    run: (node, params) => estimateFee(Array.from(node.mempool?.values?.() ?? []), params?.[0] ?? {}),
  },
  "snn_miningMetrics": {
    needsEvm: false,
    run: (node, params) => {
      if (Array.isArray(params) && params.length > 0) {
        throw new RpcParamError("snn_miningMetrics is read-only and takes no parameters", "READ_ONLY");
      }
      const closed = node?.closed === true || node?.lifecycleState === "STOPPED" || (typeof node?.lifecycleState === "function" && node.lifecycleState() === "STOPPED");
      if (closed) throw new RpcParamError("mining metrics are unavailable on a closed node", "MINING_METRICS_UNAVAILABLE");
      const ht = node?.hybridTransport ?? node?.hybridPeerTransport ?? null;
      const p2p = node?.miningP2PService ?? null;
      if (!ht && !p2p) throw new RpcParamError("mining metrics are not enabled on this node", "MINING_METRICS_DISABLED");
      // Per-node rate limit (read-only endpoint).
      const now = Date.now();
      const limit = miningMetricsRateLimit(node);
      const bucket = MINING_METRICS_RATE.get(node) ?? [];
      const live = bucket.filter((t) => now - t < MINING_METRICS_WINDOW_MS);
      if (live.length >= limit) {
        MINING_METRICS_RATE.set(node, live);
        throw new RpcParamError("mining metrics rate limit exceeded", "MINING_METRICS_RATE_LIMITED");
      }
      live.push(now);
      MINING_METRICS_RATE.set(node, live);
      const fp = (value) => createHash("sha256").update(String(value), "utf8").digest("hex").slice(0, 12);
      const sanitizeMetrics = (m) => {
        if (!m || typeof m !== "object") return null;
        const peerCounts = {};
        for (const [peer, count] of Object.entries(m.peerIdentities ?? {})) {
          peerCounts[fp(peer)] = Number(count);
        }
        // Cap peer list to keep response bounded.
        const entries = Object.entries(peerCounts).sort((a, b) => b[1] - a[1]).slice(0, 50);
        const capped = Object.fromEntries(entries);
        return {
          acceptedShares: Number(m.acceptedShares ?? 0),
          rejectedShares: Number(m.rejectedShares ?? 0),
          rejectedByReason: m.rejectedByReason && typeof m.rejectedByReason === "object" ? m.rejectedByReason : {},
          duplicates: Number(m.duplicates ?? 0),
          peerIdentityCounts: capped,
          topPeerWeight: Number(m.topPeerWeight ?? 0),
        };
      };
      const hybridRaw = (ht && typeof ht.miningMetrics === "function") ? ht.miningMetrics() : ((ht && typeof ht.metrics === "function") ? ht.metrics() : null);
      const p2pRaw = (p2p && typeof p2p.miningMetrics === "function") ? p2p.miningMetrics() : ((p2p && typeof p2p.metrics === "function") ? p2p.metrics() : null);
      const evidenceStore = ht?.evidenceStore ?? p2p?.evidenceStore ?? null;
      const storeStats = (evidenceStore && typeof evidenceStore.stats === "function") ? evidenceStore.stats() : null;
      const oldestAgeMs = (evidenceStore && typeof evidenceStore.oldestAgeMs === "function") ? evidenceStore.oldestAgeMs() : null;
      const result = {
        hybrid: sanitizeMetrics(hybridRaw),
        p2p: sanitizeMetrics(p2pRaw),
        evidenceStore: storeStats ? {
          size: Number(storeStats.size ?? 0),
          capacity: Number(storeStats.capacity ?? 0),
          evictions: Number(storeStats.evictions ?? 0),
          additions: Number(storeStats.additions ?? 0),
          duplicates: Number(storeStats.duplicates ?? 0),
          evictionPolicy: storeStats.evictionPolicy ?? null,
          oldestAgeMs: oldestAgeMs === null ? null : Number(oldestAgeMs),
        } : null,
      };
      const serialized = JSON.stringify(result);
      if (serialized.length > 32768) {
        throw new RpcParamError("mining metrics response exceeds the size limit", "MINING_METRICS_RESPONSE_TOO_LARGE");
      }
      return result;
    },
  },
};

function handleOne(node, request) {
  if (request === null || typeof request !== "object" || Array.isArray(request)) {
    return rpcError(null, RPC_ERRORS.INVALID_REQUEST, "Invalid Request");
  }
  const { id = null, jsonrpc, method, params } = request;
  if (jsonrpc !== "2.0" || typeof method !== "string") {
    return rpcError(id, RPC_ERRORS.INVALID_REQUEST, "Invalid Request");
  }
  if (params !== undefined && !Array.isArray(params)) {
    return rpcError(id, RPC_ERRORS.INVALID_REQUEST, "params must be an array when present");
  }
  const entry = Object.prototype.hasOwnProperty.call(METHODS, method) ? METHODS[method] : null;
  if (entry === null) {
    const reason = UNSUPPORTED_SIGNING_METHODS.has(method) ? "METHOD_NOT_FOUND" : null;
    return rpcError(id, RPC_ERRORS.METHOD_NOT_FOUND, "Method not found", reason);
  }
  if (entry.needsEvm && !evmEnabled(node)) {
    return rpcError(id, RPC_ERRORS.EVM_DISABLED, "EVM methods are not enabled on this chain", "EVM_DISABLED");
  }
  const toError = (err) => {
    if (err instanceof RpcParamError) return rpcError(id, RPC_ERRORS.INVALID_PARAMS, err.message, err.reason);
    if (err instanceof RpcTxError) return rpcError(id, RPC_ERRORS.TX_REJECTED, err.message, err.reason);
    return rpcError(id, RPC_ERRORS.INTERNAL, "Internal error");
  };
  try {
    const result = entry.run(node, params);
    if (result && typeof result.then === "function") {
      return result.then((value) => ({ jsonrpc: "2.0", id, result: value }), toError);
    }
    return { jsonrpc: "2.0", id, result };
  } catch (err) {
    return toError(err);
  }
}

// Accepts one request object or a batch (array). A batch returns an array of responses in the same order.
// A batch with a method that may execute a contract is handled sequentially so state reads stay ordered.
export function handleRpc(node, body) {
  if (Array.isArray(body)) {
    if (body.length === 0) return rpcError(null, RPC_ERRORS.INVALID_REQUEST, "Empty batch");
    if (body.length > MAX_RPC_BATCH_SIZE) {
      return [rpcError(null, RPC_ERRORS.INVALID_REQUEST, "Batch size exceeds the node limit")];
    }
    if (body.some((request) => request && typeof request.method === "string" && MAYBE_ASYNC_METHODS.has(request.method))) {
      return (async () => {
        const responses = [];
        for (const request of body) responses.push(await handleOne(node, request));
        return responses;
      })();
    }
    return body.map((request) => handleOne(node, request));
  }
  return handleOne(node, body);
}
