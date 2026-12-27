import { feeGetOps, feeGetSummary, attachFeeModel } from "./fee-model-unified.js";
// Ethereum-style JSON-RPC. It reads node.genesis, node.tip, node.state and node.evmMempool.
// The only write is eth_sendRawTransaction, which adds a checked entry to the EVM mempool through node.addEvmEntry.
// EVM methods answer only on chains with an explicitly selected state-root version.
// Receipts are derived from committed blocks. eth_call and eth_estimateGas cover plain transfers only.
// Wallets also need a block header and an answer for code, accounts and sync before they sign; those are
// header-only views, never fabricated values.
// Not yet here: contract calls and creation, logs.
import { createLegacyTxFromRLP } from "@ethereumjs/tx";
import { decodeTypedTx } from "../evm/typed-tx.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { TESTNET_GAS_POLICY } from "../evm/params.js";
import { isEvmAddress } from "../evm/accounts.js";
import { applyTransferEntry, INTRINSIC_GAS } from "../evm/transfer.js";
import { createTestnetCommon } from "../evm/engine.js";
import { evmChainIdOf, hasStateRoot, txId, ECON_MAX_SUPPLY } from "../chain/core.js";
import { receiptsOfBlock } from "../chain/receipts.js";

import { estimateFee } from "./fee-market.js";

export const RPC_ERRORS = Object.freeze({
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
  EVM_DISABLED: -32000,
  TX_REJECTED: -32000,
});

// Bad parameters: answered with INVALID_PARAMS.
class RpcParamError extends Error {}
// A well-formed transaction the node refuses: answered with TX_REJECTED and the reason.
class RpcTxError extends Error {}

const toHex = (n) => "0x" + BigInt(n).toString(16);
const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
const evmEnabled = (node) => hasStateRoot(node.genesis);
const chainIdOf = (node) => evmChainIdOf(node.genesis);

// "latest" is the confirmed state. "pending" also counts the EVM entries waiting in the mempool.
// Other block numbers would need history, which the node does not keep as state.
const BLOCK_TAGS = ["latest", "pending"];
const MAX_RPC_BATCH_SIZE = 100;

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

// 0x followed by 40 hex digits. Letter case is ignored, so checksummed addresses are accepted.
function addressOf(raw) {
  const address = typeof raw === "string" ? raw.toLowerCase() : "";
  if (!isEvmAddress(address)) throw new RpcParamError("address must be a 0x-prefixed 20-byte hex string");
  return address;
}

const addressParam = (params) => addressOf(params?.[0]);

const HEX_QUANTITY = /^0x[0-9a-fA-F]+$/;
const quantityOf = (raw) => {
  if (typeof raw !== "string" || !HEX_QUANTITY.test(raw)) throw new RpcParamError("value must be a 0x-prefixed hex quantity");
  return BigInt(raw);
};

// Checks a plain value transfer for eth_estimateGas and eth_call. Only transfers are accepted: no calldata and no
// contract creation. With a sender given, the sender's confirmed balance must cover the value plus the fee.
function checkPlainTransfer(node, params) {
  const call = params?.[0];
  if (call === null || typeof call !== "object" || Array.isArray(call)) throw new RpcParamError("transaction object expected");
  if (call.to === undefined) throw new RpcParamError("contract creation is not supported");
  addressOf(call.to);
  if (call.data !== undefined && call.data !== "0x" && call.data !== "") {
    throw new RpcParamError("only plain value transfers are supported");
  }
  const value = call.value === undefined ? 0n : quantityOf(call.value);
  if (call.from !== undefined) {
    const from = addressOf(call.from);
    const fee = INTRINSIC_GAS * TESTNET_GAS_POLICY.gasPriceBase;
    if (node.state.evm.get(from).balance < value + fee) throw new RpcTxError("insufficient funds for value plus fee");
  }
}

// Gas for a plain value transfer: always the intrinsic 21,000.
const estimateTransferGas = (node, params) => {
  checkPlainTransfer(node, params);
  return toHex(INTRINSIC_GAS);
};

const RAW_HEX = /^0x([0-9a-fA-F]{2})+$/;

// Decodes one signed legacy transfer using this node's configured EVM chain ID.
function entryFromRawTx(raw, chainId) {
  if (typeof raw !== "string" || !RAW_HEX.test(raw)) {
    throw new RpcParamError("raw transaction must be a 0x-prefixed hex string");
  }
  const bytes = Uint8Array.from(Buffer.from(raw.slice(2), "hex"));
  // Typed transactions: EIP-2930 (0x01) and EIP-1559 (0x02).
  if (bytes[0] === 0x01 || bytes[0] === 0x02) {
    try {
      const { entry, hash } = decodeTypedTx(raw, chainId);
      return { entry, hash };
    } catch (err) {
      throw new RpcParamError(err && err.message ? err.message : "transaction cannot be decoded");
    }
  }
  if (bytes[0] < 0xc0) throw new RpcParamError("only legacy transactions are supported");
  let tx;
  try {
    tx = createLegacyTxFromRLP(bytes, { common: createTestnetCommon(chainId) });
  } catch {
    throw new RpcParamError("transaction cannot be decoded");
  }
  if (tx.to === undefined) throw new RpcParamError("contract creation is not supported");
  if (tx.data.length > 0) throw new RpcParamError("only plain value transfers are supported");
  if (tx.gasPrice !== TESTNET_GAS_POLICY.gasPriceBase) throw new RpcParamError("gas price must equal the Testnet gas price");
  if (tx.v === undefined || tx.r === undefined || tx.s === undefined) throw new RpcParamError("transaction is not signed");
  // v = 27/28 is a pre-EIP-155 signature with no chain id: valid on every chain, so a
  // transaction signed for any other network by the same key could be replayed here.
  if (tx.v === 27n || tx.v === 28n) throw new RpcParamError("transaction must be EIP-155 replay-protected");
  const entry = {
    nonce: tx.nonce.toString(),
    gasLimit: tx.gasLimit.toString(),
    to: tx.to.toString().toLowerCase(),
    value: tx.value.toString(),
    v: tx.v.toString(),
    r: tx.r.toString(),
    s: tx.s.toString(),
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
    throw new RpcParamError("block history is not available on this node");
  }
  if (tag === "earliest") return node.blocks[0];
  if (typeof tag !== "string" || !HEX_QUANTITY.test(tag)) {
    throw new RpcParamError("only latest, pending, earliest or a retained block number is supported");
  }
  const requested = Number(BigInt(tag));
  if (!Number.isSafeInteger(requested) || requested < 0 || requested > node.tip.height || requested >= node.blocks.length) {
    throw new RpcParamError("block not found");
  }
  return node.blocks[requested];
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

function blockView(block, node = null) {
  const target = block.work ? BigInt("0x" + block.work.target) : null;
  return {
    number: toHex(block.height),
    hash: dataHex(block.hash),
    parentHash: dataHex(block.prevHash),
    nonce: block.work ? toHex(block.work.nonce) : "0x0",
    sha3Uncles: ZERO32,
    logsBloom: ZERO32,
    transactionsRoot: dataHex(block.merkleRoot),
    stateRoot: block.stateRoot ? dataHex(block.stateRoot) : ZERO32,
    receiptsRoot: ZERO32,
    miner: ZERO20,
    difficulty: target === null ? "0x0" : toHex(TWO_256 / target),
    extraData: "0x",
    gasLimit: toHex(TESTNET_GAS_POLICY.blockGasLimit),
    gasUsed: toHex(gasUsedOf(block, node)),
    baseFeePerGas: toHex(baseFeeOf(block)),
    timestamp: toHex(Math.floor(block.timestamp / 1000)),
    transactions: block.txs.map((tx) => dataHex(txId(tx))),
    uncles: [],
  };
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
    run: (_node, params) => {
      addressOf(params?.[0]);
      return "0x";
    },
  },
  eth_getBlockByNumber: {
    needsEvm: true,
    run: (node, params) => {
      if (params?.[1] !== undefined && params[1] !== false) {
        throw new RpcParamError("full transaction objects are not supported; pass false");
      }
      return blockView(blockAt(node, params?.[0]), node);
    },
  },
  eth_gasPrice: { needsEvm: true, run: (node) => toHex(baseFeeOf(node.tip)) },
  eth_estimateGas: { needsEvm: true, run: (node, params) => estimateTransferGas(node, params) },
  // Simulates a plain transfer: "0x" (no return data) when it would go through, a rejection with the reason otherwise.
  eth_call: {
    needsEvm: true,
    run: (node, params) => {
      if (params?.[1] !== undefined && params[1] !== "latest") throw new RpcParamError("only the latest block tag is supported");
      checkPlainTransfer(node, params);
      return "0x";
    },
  },
  eth_getTransactionReceipt: {
    needsEvm: true,
    run: (node, params) => {
      const hash = params?.[0];
      if (typeof hash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(hash)) {
        throw new RpcParamError("transaction hash must be 32 bytes of 0x-prefixed hex");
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
        throw new RpcParamError("transaction hash must be 32 bytes of 0x-prefixed hex");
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
      try {
        node.addEvmEntry(entry);
      } catch (err) {
        throw new RpcTxError(err.message);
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
  if (entry === null) return rpcError(id, RPC_ERRORS.METHOD_NOT_FOUND, "Method not found");
  if (entry.needsEvm && !evmEnabled(node)) {
    return rpcError(id, RPC_ERRORS.EVM_DISABLED, "EVM methods are not enabled on this chain");
  }
  try {
    return { jsonrpc: "2.0", id, result: entry.run(node, params) };
  } catch (err) {
    if (err instanceof RpcParamError) return rpcError(id, RPC_ERRORS.INVALID_PARAMS, err.message);
    if (err instanceof RpcTxError) return rpcError(id, RPC_ERRORS.TX_REJECTED, err.message);
    return rpcError(id, RPC_ERRORS.INTERNAL, "Internal error");
  }
}

// Accepts one request object or a batch (array). A batch returns an array of responses in the same order.
export function handleRpc(node, body) {
  if (Array.isArray(body)) {
    if (body.length === 0) return rpcError(null, RPC_ERRORS.INVALID_REQUEST, "Empty batch");
    if (body.length > MAX_RPC_BATCH_SIZE) {
      return [rpcError(null, RPC_ERRORS.INVALID_REQUEST, "Batch size exceeds the node limit")];
    }
    return body.map((request) => handleOne(node, request));
  }
  return handleOne(node, body);
}
