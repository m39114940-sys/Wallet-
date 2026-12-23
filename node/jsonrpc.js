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
import { evmChainIdOf, hasStateRoot, txId } from "../chain/core.js";
import { receiptsOfBlock } from "../chain/receipts.js";

export const RPC_ERRORS = Object.freeze({
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
  EVM_DISABLED: -32000,
  TX_REJECTED: -32000,
});

class RpcParamError extends Error {}
class RpcTxError extends Error {}

const toHex = (n) => "0x" + BigInt(n).toString(16);
const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
const evmEnabled = (node) => hasStateRoot(node.genesis);
const chainIdOf = (node) => evmChainIdOf(node.genesis);

const BLOCK_TAGS = ["latest", "pending"];
const MAX_RPC_BATCH_SIZE = 100;

function evmView(node, params, index) {
  const tag = params?.[index] ?? "latest";
  if (!BLOCK_TAGS.includes(tag)) throw new RpcParamError("only the latest and pending block tags are supported");
  if (tag === "latest") return node.state.evm;
  if (node.evmMempoolState !== undefined && node.evmMempoolState !== null) return node.evmMempoolState;
  if (!node.evmMempool || node.evmMempool.size === 0) return node.state.evm;
  const view = node.state.evm.clone();
  const chainId = chainIdOf(node);
  for (const entry of node.evmMempool.values()) {
    try { applyTransferEntry(view, entry, chainId); } catch {}
  }
  return view;
}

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

const estimateTransferGas = (node, params) => { checkPlainTransfer(node, params); return toHex(INTRINSIC_GAS); };

const RAW_HEX = /^0x([0-9a-fA-F]{2})+$/;

function entryFromRawTx(raw, chainId) {
  if (typeof raw !== "string" || !RAW_HEX.test(raw)) throw new RpcParamError("raw transaction must be a 0x-prefixed hex string");
  const bytes = Uint8Array.from(Buffer.from(raw.slice(2), "hex"));
  if (bytes.length === 0) throw new RpcParamError("empty transaction");
  if (bytes[0] === 1 || bytes[0] === 2) {
    let decoded;
    try { decoded = decodeTypedTx(raw, chainId); } catch (e) { throw new RpcParamError(e.message); }
    return { entry: decoded.entry, hash: decoded.hash };
  }
  if (bytes[0] < 0xc0) throw new RpcParamError("only legacy transactions are supported");
  let tx;
  try { tx = createLegacyTxFromRLP(bytes, { common: createTestnetCommon(chainId) }); } catch { throw new RpcParamError("transaction cannot be decoded"); }
  if (tx.to === undefined) throw new RpcParamError("contract creation is not supported");
  if (tx.data.length > 0) throw new RpcParamError("only plain value transfers are supported");
  if (tx.gasPrice !== TESTNET_GAS_POLICY.gasPriceBase) throw new RpcParamError("gas price must equal the Testnet gas price");
  if (tx.chainId !== undefined && BigInt(tx.chainId) !== BigInt(chainId)) throw new RpcParamError("chain id mismatch");
  if (tx.v === 27n || tx.v === 28n) throw new RpcParamError("transaction must be replay-protected");
  const entry = { type: 0, nonce: tx.nonce.toString(), gasLimit: tx.gasLimit.toString(), to: tx.to.toString().toLowerCase(), value: tx.value.toString(), gasPrice: tx.gasPrice.toString(), v: tx.v.toString(), r: tx.r.toString(), s: tx.s.toString() };
  const hash = "0x" + Buffer.from(keccak_256(bytes)).toString("hex");
  return { entry, hash };
}

const METHODS = {
  eth_chainId: { needsEvm: true, run: (node) => toHex(chainIdOf(node)) },
  eth_blockNumber: { needsEvm: true, run: (node) => toHex(node.tip?.height ?? 0) },
  eth_getBalance: { needsEvm: true, run: (node, params) => toHex(evmView(node, params, 1).get(addressParam(params)).balance) },
  eth_getTransactionCount: { needsEvm: true, run: (node, params) => toHex(evmView(node, params, 1).get(addressParam(params)).nonce) },
  eth_estimateGas: { needsEvm: true, run: (node, params) => { checkPlainTransfer(node, params); return toHex(INTRINSIC_GAS); } },
  eth_sendRawTransaction: { needsEvm: true, run: (node, params) => { const { entry, hash } = entryFromRawTx(params?.[0], chainIdOf(node)); try { node.addEvmEntry(entry); } catch (err) { throw new RpcTxError(err.message); } return hash; } },
  eth_getTransactionReceipt: { needsEvm: true, run: (node, params) => { const hash = params?.[0]; if (typeof hash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new RpcParamError("transaction hash must be 32 bytes of 0x-prefixed hex"); return node.evmReceipt(hash.toLowerCase()); } },
  eth_getTransactionByHash: { needsEvm: true, run: (node, params) => { const hash = params?.[0]; if (typeof hash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new RpcParamError("transaction hash must be 32 bytes of 0x-prefixed hex"); return node.evmTransaction(hash.toLowerCase()); } },
};

function handleOne(node, request) {
  if (request === null || typeof request !== "object" || Array.isArray(request)) return rpcError(null, RPC_ERRORS.INVALID_REQUEST, "Invalid Request");
  const { id = null, jsonrpc, method, params } = request;
  if (jsonrpc !== "2.0" || typeof method !== "string") return rpcError(id, RPC_ERRORS.INVALID_REQUEST, "Invalid Request");
  if (params !== undefined && !Array.isArray(params)) return rpcError(id, RPC_ERRORS.INVALID_REQUEST, "params must be an array when present");
  const entry = Object.prototype.hasOwnProperty.call(METHODS, method) ? METHODS[method] : null;
  if (entry === null) return rpcError(id, RPC_ERRORS.METHOD_NOT_FOUND, "Method not found");
  if (entry.needsEvm && !evmEnabled(node)) return rpcError(id, RPC_ERRORS.EVM_DISABLED, "EVM methods are not enabled on this chain");
  try { return { jsonrpc: "2.0", id, result: entry.run(node, params) }; }
  catch (err) {
    if (err instanceof RpcParamError) return rpcError(id, RPC_ERRORS.INVALID_PARAMS, err.message);
    if (err instanceof RpcTxError) return rpcError(id, RPC_ERRORS.TX_REJECTED, err.message);
    return rpcError(id, RPC_ERRORS.INTERNAL, "Internal error");
  }
}

export function handleRpc(node, body) {
  if (Array.isArray(body)) {
    if (body.length === 0) return rpcError(null, RPC_ERRORS.INVALID_REQUEST, "Empty batch");
    if (body.length > MAX_RPC_BATCH_SIZE) return [rpcError(null, RPC_ERRORS.INVALID_REQUEST, "Batch size exceeds the node limit")];
    return body.map((request) => handleOne(node, request));
  }
  return handleOne(node, body);
}
