// Applies one signed value transfer to EVM account state. Deterministic: the same entry on the same state gives the same result.
// The entry carries only the signed fields. The sender is recovered from the signature, never supplied.
// Any invalid entry throws, and the caller refuses the whole block.
import { createLegacyTx, createTx } from "@ethereumjs/tx";
import { EvmError } from "./errors.js";
import { createTestnetCommon } from "./engine.js";
import { checkGasLimit } from "./gas.js";
import { isEvmAddress } from "./accounts.js";
import { validateAccessList } from "./typed-tx.js";
import { TESTNET_GAS_POLICY, EVM_CHAIN_IDS } from "./params.js";
import { effectiveGasPrice as computeEffectiveGasPrice } from "../chain/fees.js";
import { evmGasFee } from "../econ/fee-policy.js";

export const INTRINSIC_GAS = 21_000n; // a plain value transfer always uses exactly this much gas
const DECIMAL = /^(0|[1-9][0-9]*)$/;
const SIGNED_FIELDS = ["nonce", "gasLimit", "value", "v", "r", "s"];
const HEX_BYTES = /^0x([0-9a-f]{2})+$/;

const hexToBytes = (hex) => Uint8Array.from(Buffer.from(hex.slice(2), "hex"));

// Throws a printed, distinct code for a stale or future nonce. Exact sequential order is required:
// no gaps and no reuse.
export function assertNonce(accounts, sender, expectedNonce) {
  const accountNonce = BigInt(accounts.get(sender).nonce);
  const expected = BigInt(expectedNonce);
  if (expected < accountNonce) {
    throw new EvmError("NONCE_TOO_LOW", `nonce ${expected} is lower than the account nonce ${accountNonce}`);
  }
  if (expected > accountNonce) {
    throw new EvmError("NONCE_TOO_HIGH", `nonce ${expected} is higher than the account nonce ${accountNonce}`);
  }
  return accountNonce;
}

// Validates and decodes a signed legacy or typed entry. Pure validation: reads no account state
// and moves nothing. Returns { type, sender, value, gasLimit, to, data, accessList, effectiveGasPrice, baseFee }.
export function decodeEvmEntry(entry, chainId, baseFee = TESTNET_GAS_POLICY.gasPriceBase) {
  if (chainId !== EVM_CHAIN_IDS.testnet && chainId !== Number(EVM_CHAIN_IDS.testnet)) {
    throw new EvmError("EVM_GAS_POLICY_UNAVAILABLE", "EVM gas policy is not configured for this chain");
  }
  if (entry === null || typeof entry !== "object") throw new EvmError("BAD_ENTRY", "transfer entry must be an object");

  const type = entry.type === undefined ? 0 : Number(entry.type);
  const blockBaseFee = typeof baseFee === "bigint" ? baseFee : BigInt(baseFee ?? TESTNET_GAS_POLICY.gasPriceBase);
  if (type !== 0 && type !== 1 && type !== 2) {
    throw new EvmError("BAD_ENTRY", "unknown transaction type");
  }

  let data = "0x";
  if (entry.data !== undefined) {
    if (typeof entry.data !== "string" || !HEX_BYTES.test(entry.data)) {
      throw new EvmError("BAD_DATA", "data must be non-empty, 0x-prefixed, lowercase even-length hex");
    }
    data = entry.data;
  }
  const dataBytes = data === "0x" ? new Uint8Array(0) : hexToBytes(data);

  if (type === 0) {
    for (const field of SIGNED_FIELDS) {
      if (typeof entry[field] !== "string" || !DECIMAL.test(entry[field])) {
        throw new EvmError("BAD_ENTRY", `${field} must be a decimal string`);
      }
    }
    const to = entry.to === undefined || entry.to === null ? null : entry.to;
    if (to !== null && !isEvmAddress(to)) throw new EvmError("BAD_ADDRESS", "recipient must be a valid EVM address");
    if (entry.v === "27" || entry.v === "28") {
      throw new EvmError("UNPROTECTED_SIGNATURE", "transaction must be EIP-155 replay-protected");
    }
    const gasLimit = BigInt(entry.gasLimit);
    if (gasLimit < INTRINSIC_GAS) throw new EvmError("GAS_TOO_LOW", "gas limit is below the transfer's intrinsic gas");
    checkGasLimit(gasLimit, TESTNET_GAS_POLICY);
    let sender;
    try {
      const tx = createLegacyTx(
        {
          nonce: BigInt(entry.nonce),
          gasPrice: TESTNET_GAS_POLICY.gasPriceBase,
          gasLimit,
          to: to === null ? undefined : hexToBytes(to),
          value: BigInt(entry.value),
          data: dataBytes,
          v: BigInt(entry.v),
          r: BigInt(entry.r),
          s: BigInt(entry.s),
        },
        { common: createTestnetCommon(chainId) },
      );
      sender = tx.getSenderAddress().toString().toLowerCase();
    } catch {
      throw new EvmError("BAD_SIGNATURE", "transaction signature cannot be verified for this chain");
    }
    return {
      type,
      sender,
      value: BigInt(entry.value),
      gasLimit,
      to,
      data,
      accessList: [],
      effectiveGasPrice: TESTNET_GAS_POLICY.gasPriceBase,
      baseFee: blockBaseFee,
    };
  }

  // ---- typed (type 1 or 2) ----
  if (typeof entry.nonce !== "string" || !DECIMAL.test(entry.nonce)) throw new EvmError("BAD_ENTRY", "nonce must be a decimal string");
  if (typeof entry.gasLimit !== "string" || !DECIMAL.test(entry.gasLimit)) throw new EvmError("BAD_ENTRY", "gasLimit must be a decimal string");
  if (typeof entry.value !== "string" || !DECIMAL.test(entry.value)) throw new EvmError("BAD_ENTRY", "value must be a decimal string");
  if (typeof entry.v !== "string" || !DECIMAL.test(entry.v)) throw new EvmError("BAD_ENTRY", "v must be a decimal string");
  if (typeof entry.r !== "string" || !DECIMAL.test(entry.r)) throw new EvmError("BAD_ENTRY", "r must be a decimal string");
  if (typeof entry.s !== "string" || !DECIMAL.test(entry.s)) throw new EvmError("BAD_ENTRY", "s must be a decimal string");
  const to = entry.to === undefined || entry.to === null ? null : entry.to;
  if (to !== null && (typeof to !== "string" || !isEvmAddress(to))) throw new EvmError("BAD_ADDRESS", "recipient must be a valid EVM address");
  if (typeof entry.chainId !== "number") throw new EvmError("BAD_ENTRY", "chainId must be a number");
  if (entry.chainId !== chainId && entry.chainId !== Number(chainId)) throw new EvmError("BAD_CHAIN", "chain id does not match");

  const gasLimit = BigInt(entry.gasLimit);
  if (gasLimit < INTRINSIC_GAS) throw new EvmError("GAS_TOO_LOW", "gas limit is below the transfer's intrinsic gas");
  checkGasLimit(gasLimit, TESTNET_GAS_POLICY);

  if (type === 1) {
    if (typeof entry.gasPrice !== "string" || !DECIMAL.test(entry.gasPrice)) throw new EvmError("BAD_ENTRY", "gasPrice must be a decimal string");
    if (BigInt(entry.gasPrice) !== TESTNET_GAS_POLICY.gasPriceBase) throw new EvmError("BAD_GAS_PRICE", "gas price must equal the Testnet gas price");
  }
  if (type === 2) {
    if (typeof entry.maxFeePerGas !== "string" || !DECIMAL.test(entry.maxFeePerGas)) throw new EvmError("BAD_ENTRY", "maxFeePerGas must be a decimal string");
    if (typeof entry.maxPriorityFeePerGas !== "string" || !DECIMAL.test(entry.maxPriorityFeePerGas)) throw new EvmError("BAD_ENTRY", "maxPriorityFeePerGas must be a decimal string");
    if (BigInt(entry.maxPriorityFeePerGas) > BigInt(entry.maxFeePerGas)) throw new EvmError("BAD_PRIORITY", "max priority fee must not exceed max fee");
    if (BigInt(entry.maxFeePerGas) < TESTNET_GAS_POLICY.gasPriceBase) throw new EvmError("BAD_FEE", "max fee per gas must be at least the Testnet gas price");
    if (BigInt(entry.maxFeePerGas) < blockBaseFee) throw new EvmError("BAD_FEE", "max fee per gas must be at least the block base fee");
  }
  validateAccessList(entry.accessList);

  let sender;
  try {
    const txData = {
      type,
      chainId: BigInt(entry.chainId),
      nonce: BigInt(entry.nonce),
      gasLimit,
      to: to === null ? undefined : to,
      value: BigInt(entry.value),
      data: dataBytes,
      accessList: entry.accessList,
      v: BigInt(entry.v),
      r: BigInt(entry.r),
      s: BigInt(entry.s),
    };
    if (type === 1) txData.gasPrice = BigInt(entry.gasPrice);
    if (type === 2) {
      txData.maxFeePerGas = BigInt(entry.maxFeePerGas);
      txData.maxPriorityFeePerGas = BigInt(entry.maxPriorityFeePerGas);
    }
    const tx = createTx(txData, { common: createTestnetCommon(chainId) });
    sender = tx.getSenderAddress().toString().toLowerCase();
  } catch {
    throw new EvmError("BAD_SIGNATURE", "transaction signature cannot be verified for this chain");
  }

  let effectiveGasPrice;
  if (type === 1) {
    effectiveGasPrice = BigInt(entry.gasPrice);
  } else if (type === 2) {
    effectiveGasPrice = computeEffectiveGasPrice({ baseFee: blockBaseFee, maxFeePerGas: BigInt(entry.maxFeePerGas), maxPriorityFeePerGas: BigInt(entry.maxPriorityFeePerGas) });
  } else {
    effectiveGasPrice = TESTNET_GAS_POLICY.gasPriceBase;
  }
  return {
    type,
    sender,
    value: BigInt(entry.value),
    gasLimit,
    to,
    data,
    accessList: entry.accessList,
    effectiveGasPrice,
    baseFee: blockBaseFee,
  };
}

// entry: legacy { nonce, gasLimit, to, value, v, r, s } or typed { type:1|2, ... }.
export function applyTransferEntry(accounts, entry, chainId, baseFee = TESTNET_GAS_POLICY.gasPriceBase) {
  const decoded = decodeEvmEntry(entry, chainId, baseFee);
  if (decoded.to === null || decoded.data !== "0x" || (decoded.accessList?.length ?? 0) > 0) {
    throw new EvmError("NOT_A_TRANSFER", "applyTransferEntry only applies plain value transfers without calldata");
  }
  assertNonce(accounts, decoded.sender, entry.nonce);
  const fee = evmGasFee(INTRINSIC_GAS, decoded.effectiveGasPrice);
  accounts.debit(decoded.sender, decoded.value + fee);
  accounts.credit(decoded.to, decoded.value);
  accounts.bumpNonce(decoded.sender);
  return {
    sender: decoded.sender,
    fee,
    effectiveGasPrice: decoded.effectiveGasPrice,
    baseFee: decoded.baseFee,
  };
}
