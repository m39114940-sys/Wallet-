// EVM receipts for the new Testnet. They are derived from certified blocks and never stored in them,
// so block hashes and state roots do not change. Each receipt is rebuilt from the entry's signed fields,
// so its transaction hash is the one the wallet computed for the raw transaction.
import { createLegacyTx, createTx } from "@ethereumjs/tx";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { createTestnetCommon } from "../evm/engine.js";
import { TESTNET_GAS_POLICY, EVM_CHAIN_IDS } from "../evm/params.js";
import { INTRINSIC_GAS } from "../evm/transfer.js";
import { effectiveGasPrice as computeEffectiveGasPrice } from "../chain/fees.js";

const hexOf = (bytes) => "0x" + Buffer.from(bytes).toString("hex");
const toHex = (n) => "0x" + BigInt(n).toString(16);
const ZERO_BLOOM = "0x" + "00".repeat(256);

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
        to: Uint8Array.from(Buffer.from(entry.to.slice(2), "hex")),
        value: BigInt(entry.value),
        data: new Uint8Array(0),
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
    to: entry.to,
    value: BigInt(entry.value),
    data: new Uint8Array(0),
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
  return {
    hash,
    nonce: toHex(tx.nonce),
    blockHash: where.blockHash,
    blockNumber: where.blockNumber === null ? null : toHex(where.blockNumber),
    transactionIndex: where.index === null ? null : toHex(where.index),
    from: tx.getSenderAddress().toString().toLowerCase(),
    to: entry.to,
    value: toHex(tx.value),
    gas: toHex(tx.gasLimit),
    gasPrice: toHex(tx.gasPrice ?? TESTNET_GAS_POLICY.gasPriceBase),
    input: "0x",
    type: toHex(tx.type ?? 0),
    v: toHex(tx.v),
    r: toHex(tx.r),
    s: toHex(tx.s),
  };
}

// Transactions of one block's EVM entries, in block order, as [{ hash, transaction }]. Empty when none.
// Each object carries the same blockHash/blockNumber the receipt for that hash reports.
export function transactionsOfBlock(block) {
  if (!Array.isArray(block.evmTxs) || block.evmTxs.length === 0) return [];
  return block.evmTxs.map((entry, index) => {
    const tx = signedTxOf(entry);
    const hash = hexOf(keccak_256(tx.serialize()));
    return {
      hash,
      transaction: transactionView(entry, tx, hash, { blockHash: block.hash, blockNumber: block.height, index }),
    };
  });
}

// The transaction object for an entry still waiting in the mempool: mined fields are null.
export function pendingTransaction(entry, hash) {
  return transactionView(entry, signedTxOf(entry), hash, { blockHash: null, blockNumber: null, index: null });
}

// Receipts for the EVM entries of one block, in block order, as [{ hash, receipt }]. Empty when the block has none.
// Every entry in a certified block succeeded, so each receipt reports success.
export function receiptsOfBlock(block) {
  if (!Array.isArray(block.evmTxs) || block.evmTxs.length === 0) return [];
  const blockBaseFee = block.baseFeePerGas !== undefined ? BigInt(block.baseFeePerGas) : TESTNET_GAS_POLICY.gasPriceBase;
  let cumulative = 0n;
  return block.evmTxs.map((entry, index) => {
    const tx = signedTxOf(entry);
    const entryType = entry.type === undefined ? 0 : Number(entry.type);
    let effectiveGasPrice = TESTNET_GAS_POLICY.gasPriceBase;
    if (entryType === 1) effectiveGasPrice = BigInt(entry.gasPrice);
    if (entryType === 2) {
      effectiveGasPrice = computeEffectiveGasPrice({ baseFee: blockBaseFee, maxFeePerGas: BigInt(entry.maxFeePerGas), maxPriorityFeePerGas: BigInt(entry.maxPriorityFeePerGas) });
    }
    cumulative += INTRINSIC_GAS;
    const hash = hexOf(keccak_256(tx.serialize()));
    return {
      hash,
      receipt: {
        transactionHash: hash,
        transactionIndex: toHex(index),
        blockHash: block.hash,
        blockNumber: toHex(block.height),
        from: tx.getSenderAddress().toString().toLowerCase(),
        to: entry.to,
        cumulativeGasUsed: toHex(cumulative),
        gasUsed: toHex(INTRINSIC_GAS),
        effectiveGasPrice: toHex(effectiveGasPrice),
        baseFeePerGas: toHex(blockBaseFee),
        contractAddress: null,
        logs: [],
        logsBloom: ZERO_BLOOM,
        status: "0x1",
        type: toHex(entryType),
      },
    };
  });
}
