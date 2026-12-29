// EVM receipts for the new Testnet. They are derived from certified blocks and never stored in them,
// so block hashes and state roots do not change. Each receipt is rebuilt from the entry's signed fields,
// so its transaction hash is the one the wallet computed for the raw transaction.
import { createLegacyTx, createTx } from "@ethereumjs/tx";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { createTestnetCommon } from "../evm/engine.js";
import { TESTNET_GAS_POLICY, EVM_CHAIN_IDS } from "../evm/params.js";
import { INTRINSIC_GAS } from "../evm/transfer.js";
import { effectiveGasPrice as computeEffectiveGasPrice } from "../chain/fees.js";
import { RLP } from "@ethereumjs/rlp";
import { unhashedMptRoot, EMPTY_TRIE_ROOT } from "../evm/state.js";

const hexOf = (bytes) => "0x" + Buffer.from(bytes).toString("hex");
const toHex = (n) => "0x" + BigInt(n).toString(16);
const ZERO_BLOOM = "0x" + "00".repeat(256);
const dataHex = (value) => (typeof value === "string" && value.startsWith("0x") ? value : "0x" + value);
const bytesOf = (hex) => (hex && hex !== "0x" ? Uint8Array.from(Buffer.from(hex.slice(2), "hex")) : new Uint8Array(0));

function intToBytes(value) {
  if (value === 0n) return new Uint8Array(0);
  let hex = value.toString(16);
  if (hex.length % 2 !== 0) hex = "0" + hex;
  return Uint8Array.from(Buffer.from(hex, "hex"));
}

// Block-level bloom: bitwise OR of the receipt blooms, as Ethereum defines it.
export function logsBloomOfReceipts(receipts) {
  const bloom = new Uint8Array(256);
  for (const receipt of receipts) {
    const bytes = bytesOf(receipt.logsBloom);
    for (let i = 0; i < 256; i++) bloom[i] |= bytes[i] ?? 0;
  }
  return hexOf(bloom);
}

// Ethereum receipts trie root over RLP-encoded receipts keyed by RLP(transaction index).
// Typed receipts are encoded as type byte followed by the RLP list (EIP-2718).
export function receiptsRootOf(receipts) {
  if (!Array.isArray(receipts) || receipts.length === 0) return EMPTY_TRIE_ROOT;
  const pairs = receipts.map((receipt, index) => {
    const logs = (receipt.logs ?? []).map((log) => [
      bytesOf(log.address),
      (log.topics ?? []).map((topic) => bytesOf(topic)),
      bytesOf(log.data),
    ]);
    const fields = [
      intToBytes(receipt.status === "0x1" ? 1n : 0n),
      intToBytes(BigInt(receipt.cumulativeGasUsed)),
      bytesOf(receipt.logsBloom),
      logs,
    ];
    const encoded = RLP.encode(fields);
    const type = Number(BigInt(receipt.type ?? "0x0"));
    const value = type === 0 ? encoded : Uint8Array.from([type, ...encoded]);
    return { key: RLP.encode(intToBytes(BigInt(index))), value };
  });
  return unhashedMptRoot(pairs);
}

// Ethereum logs bloom: 256 bytes, three low bits of keccak(address/topic) per set bit.
export function logsBloomOf(logs) {
  const bloom = new Uint8Array(256);
  const add = (hex) => {
    if (typeof hex !== "string" || !/^0x[0-9a-fA-F]*$/.test(hex)) return;
    const hash = keccak_256(bytesOf(hex.toLowerCase()));
    for (let i = 0; i < 6; i += 2) {
      const bit = ((hash[i] << 8) | hash[i + 1]) & 0x7ff;
      bloom[255 - (bit >> 3)] |= 1 << (bit & 7);
    }
  };
  for (const log of logs) {
    add(log.address);
    for (const topic of log.topics ?? []) add(topic);
  }
  return hexOf(bloom);
}

// The signed transaction an entry stands for (legacy or typed).
function signedTxOf(entry) {
  const type = entry.type === undefined ? 0 : Number(entry.type);
  const chainId = entry.chainId !== undefined ? entry.chainId : EVM_CHAIN_IDS.testnet;
  if (type === 0) {
    return createLegacyTx(
      {
        nonce: BigInt(entry.nonce),
        gasPrice: TESTNET_GAS_POLICY.gasPriceBase,
        gasLimit: BigInt(entry.gasLimit),
        to: entry.to === null || entry.to === undefined ? undefined : bytesOf(entry.to),
        value: BigInt(entry.value),
        data: bytesOf(entry.data),
        v: BigInt(entry.v),
        r: BigInt(entry.r),
        s: BigInt(entry.s),
      },
      { common: createTestnetCommon(chainId) },
    );
  }
  const txData = {
    type,
    chainId: BigInt(chainId),
    nonce: BigInt(entry.nonce),
    gasLimit: BigInt(entry.gasLimit),
    to: entry.to === null || entry.to === undefined ? undefined : entry.to,
    value: BigInt(entry.value),
    data: bytesOf(entry.data),
    accessList: entry.accessList || [],
    v: BigInt(entry.v),
    r: BigInt(entry.r),
    s: BigInt(entry.s),
  };
  if (type === 1) txData.gasPrice = BigInt(entry.gasPrice);
  if (type === 2) {
    txData.maxFeePerGas = BigInt(entry.maxFeePerGas);
    txData.maxPriorityFeePerGas = BigInt(entry.maxPriorityFeePerGas);
  }
  return createTx(txData, { common: createTestnetCommon(chainId) });
}

// Transaction hash of one entry: keccak over the signed legacy transaction, the same hash the wallet
// computed for the raw transaction it sent.
export function transactionHashOf(entry) {
  return hexOf(keccak_256(signedTxOf(entry).serialize()));
}

// Ethereum-shaped transaction object for one entry. Mined fields are null while the entry is still
// in the mempool. No block timestamps or base fee exist here, so no maxFeePerGas fields are offered.
function transactionView(entry, tx, hash, where) {
  const view = {
    hash,
    nonce: toHex(tx.nonce),
    blockHash: where.blockHash,
    blockNumber: where.blockNumber === null ? null : toHex(where.blockNumber),
    transactionIndex: where.index === null ? null : toHex(where.index),
    from: tx.getSenderAddress().toString().toLowerCase(),
    to: entry.to ?? null,
    value: toHex(tx.value),
    gas: toHex(tx.gasLimit),
    gasPrice: toHex(tx.gasPrice ?? TESTNET_GAS_POLICY.gasPriceBase),
    input: entry.data ?? "0x",
    type: toHex(tx.type ?? 0),
    v: toHex(tx.v),
    r: toHex(tx.r),
    s: toHex(tx.s),
  };
  const type = tx.type ?? 0;
  if (type === 1) {
    view.chainId = toHex(tx.chainId);
    view.accessList = (tx.accessList ?? []).map((item) => ({
      address: "0x" + Buffer.from(item[0] ?? item.address ?? []).toString("hex"),
      storageKeys: (item[1] ?? item.storageKeys ?? []).map((key) => (typeof key === "string" ? key : "0x" + Buffer.from(key).toString("hex"))),
    }));
  }
  if (type === 2) {
    view.chainId = toHex(tx.chainId);
    view.maxFeePerGas = toHex(tx.maxFeePerGas);
    view.maxPriorityFeePerGas = toHex(tx.maxPriorityFeePerGas);
    view.accessList = (tx.accessList ?? []).map((item) => ({
      address: "0x" + Buffer.from(item[0] ?? item.address ?? []).toString("hex"),
      storageKeys: (item[1] ?? item.storageKeys ?? []).map((key) => (typeof key === "string" ? key : "0x" + Buffer.from(key).toString("hex"))),
    }));
  }
  return view;
}

// Transactions of one block's EVM entries, in block order, as [{ hash, transaction }]. Empty when none.
// Each object carries the same blockHash/blockNumber the receipt for that hash reports.
export function transactionsOfBlock(block) {
  if (!Array.isArray(block.evmTxs) || block.evmTxs.length === 0) return [];
  const offset = Array.isArray(block.txs) ? block.txs.length : 0;
  return block.evmTxs.map((entry, evmIndex) => {
    const tx = signedTxOf(entry);
    const hash = hexOf(keccak_256(tx.serialize()));
    return {
      hash,
      transaction: transactionView(entry, tx, hash, { blockHash: dataHex(block.hash), blockNumber: block.height, index: offset + evmIndex }),
    };
  });
}

// The transaction object for an entry still waiting in the mempool: mined fields are null.
export function pendingTransaction(entry, hash) {
  return transactionView(entry, signedTxOf(entry), hash, { blockHash: null, blockNumber: null, index: null });
}

// Receipts for the EVM entries of one block, in block order, as [{ hash, receipt }]. Empty when the block has none.
// `results` is the execution result list produced by applyBlock for that block (status, gasUsed,
// logs, contractAddress, effectiveGasPrice, baseFee). Without it, entries default to a successful
// 21,000-gas plain transfer, which is what transfer-only blocks contain. Ordering is block order only.
export function receiptsOfBlock(block, results = null) {
  if (!Array.isArray(block.evmTxs) || block.evmTxs.length === 0) return [];
  const blockBaseFee = block.baseFeePerGas !== undefined ? BigInt(block.baseFeePerGas) : TESTNET_GAS_POLICY.gasPriceBase;
  let cumulative = 0n;
  let logIndex = 0;
  const offset = Array.isArray(block.txs) ? block.txs.length : 0;
  return block.evmTxs.map((entry, evmIndex) => {
    const index = offset + evmIndex;
    const tx = signedTxOf(entry);
    const entryType = entry.type === undefined ? 0 : Number(entry.type);
    let effectiveGasPrice = TESTNET_GAS_POLICY.gasPriceBase;
    if (entryType === 1) effectiveGasPrice = BigInt(entry.gasPrice);
    if (entryType === 2) {
      effectiveGasPrice = computeEffectiveGasPrice({ baseFee: blockBaseFee, maxFeePerGas: BigInt(entry.maxFeePerGas), maxPriorityFeePerGas: BigInt(entry.maxPriorityFeePerGas) });
    }
    const result = Array.isArray(results) ? results[index] : undefined;
    const gasUsed = typeof result?.gasUsed === "bigint" ? result.gasUsed : INTRINSIC_GAS;
    const status = result?.status === 0 ? 0 : 1;
    if (result?.effectiveGasPrice !== undefined) effectiveGasPrice = result.effectiveGasPrice;
    const receiptBaseFee = result?.baseFee !== undefined ? result.baseFee : blockBaseFee;
    const receiptContractAddress = status === 1 ? (result?.contractAddress ?? null) : null;
    cumulative += gasUsed;
    const hash = hexOf(keccak_256(tx.serialize()));
    const rawLogs = status === 1 && Array.isArray(result?.logs) ? result.logs : [];
    const logs = rawLogs.map((log) => ({
      address: log.address.toLowerCase(),
      topics: (log.topics ?? []).map((topic) => topic.toLowerCase()),
      data: log.data ?? "0x",
      blockNumber: toHex(block.height),
      blockHash: dataHex(block.hash),
      transactionHash: hash,
      transactionIndex: toHex(index),
      logIndex: toHex(logIndex++),
      removed: false,
    }));
    return {
      hash,
      receipt: {
        transactionHash: hash,
        transactionIndex: toHex(index),
        blockHash: dataHex(block.hash),
        blockNumber: toHex(block.height),
        from: tx.getSenderAddress().toString().toLowerCase(),
        to: entry.to ?? null,
        cumulativeGasUsed: toHex(cumulative),
        gasUsed: toHex(gasUsed),
        effectiveGasPrice: toHex(effectiveGasPrice),
        baseFeePerGas: toHex(receiptBaseFee),
        contractAddress: receiptContractAddress,
        logs,
        logsBloom: logsBloomOf(logs),
        status: `0x${status}`,
        type: toHex(entryType),
      },
    };
  });
}
