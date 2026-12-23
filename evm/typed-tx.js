import { createTxFromRLP } from "@ethereumjs/tx";
import { createTestnetCommon } from "./engine.js";
import { TESTNET_GAS_POLICY } from "./params.js";
import { keccak_256 } from "@noble/hashes/sha3.js";

export function decodeTypedTx(raw, chainId) {
  if (typeof raw !== "string" || !/^0x[0-9a-fA-F]+$/.test(raw)) throw new Error("raw transaction must be 0x-prefixed hex");
  const bytes = Uint8Array.from(Buffer.from(raw.slice(2), "hex"));
  if (bytes.length === 0) throw new Error("empty transaction");
  const typeByte = bytes[0];
  if (typeByte !== 1 && typeByte !== 2) throw new Error("only 2930 (0x01) and 1559 (0x02) typed transactions are supported");
  const common = createTestnetCommon(chainId);
  let tx;
  try { tx = createTxFromRLP(bytes, { common }); } catch { throw new Error("transaction cannot be decoded"); }
  if (tx.to === undefined) throw new Error("contract creation is not supported");
  if (tx.data && tx.data.length > 0) throw new Error("only plain value transfers are supported");
  if (BigInt(tx.chainId) !== BigInt(chainId)) throw new Error("chain id mismatch");
  if (typeByte === 2) {
    if (tx.maxPriorityFeePerGas > tx.maxFeePerGas) throw new Error("maxPriorityFeePerGas must be <= maxFeePerGas");
    if (tx.maxFeePerGas <= 0n) throw new Error("maxFeePerGas must be positive");
    if (tx.maxFeePerGas < TESTNET_GAS_POLICY.gasPriceBase) throw new Error("maxFeePerGas below Testnet base");
  }
  if (typeByte === 1) {
    if (tx.gasPrice !== TESTNET_GAS_POLICY.gasPriceBase) throw new Error("gas price must equal the Testnet gas price");
  }
  const al = tx.accessList || [];
  if (al.length > 256) throw new Error("access list too large");
  for (const item of al) {
    if (!item.address || !Array.isArray(item.storageKeys)) throw new Error("malformed access list");
    if (item.storageKeys.length > 256) throw new Error("access list storage keys too large");
  }
  if (tx.v === undefined && tx.yParity === undefined) throw new Error("transaction is not signed");
  if (tx.v === 27n || tx.v === 28n) throw new Error("transaction must be replay-protected");
  const entry = {
    type: typeByte,
    nonce: tx.nonce.toString(),
    gasLimit: tx.gasLimit.toString(),
    to: tx.to.toString().toLowerCase(),
    value: tx.value.toString(),
    v: (tx.v !== undefined ? tx.v : tx.yParity).toString(),
    r: tx.r.toString(),
    s: tx.s.toString(),
  };
  if (typeByte === 1) { entry.gasPrice = tx.gasPrice.toString(); entry.accessList = al; }
  if (typeByte === 2) { entry.maxFeePerGas = tx.maxFeePerGas.toString(); entry.maxPriorityFeePerGas = tx.maxPriorityFeePerGas.toString(); entry.accessList = al; }
  const hash = "0x" + Buffer.from(keccak_256(bytes)).toString("hex");
  return { entry, hash, type: typeByte, tx };
}

export function effectiveGasPrice(typeByte, tx, baseFee) {
  const bf = baseFee ?? TESTNET_GAS_POLICY.gasPriceBase;
  if (typeByte === 1 || typeByte === 0) return tx.gasPrice ?? TESTNET_GAS_POLICY.gasPriceBase;
  const priority = tx.maxPriorityFeePerGas < (tx.maxFeePerGas - bf) ? tx.maxPriorityFeePerGas : (tx.maxFeePerGas - bf);
  return bf + (priority < 0n ? 0n : priority);
}
