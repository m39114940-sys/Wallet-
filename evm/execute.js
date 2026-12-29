// Executes one signed EVM entry against EVM account state. Plain value transfers keep the
// exact synchronous path in transfer.js; entries with calldata, access lists, or contract
// creation run on @ethereumjs/evm pinned to the Shanghai hardfork.
//
// What this covers: legacy/2930/1559 signatures, Shanghai opcodes (PUSH0, SELFBALANCE,
// CHAINID, deferred SELFDESTRUCT cleanup), EIP-3860 initcode limit and word gas, intrinsic
// gas, strict nonce order, exact fee debit through econ/fee-policy.js, and atomic revert.
// What it does not cover: Cancun opcodes (MCOPY, tstore/tload, EIP-6780), blob transactions,
// block-level opcodes beyond the EVM defaults, and Ethereum mainnet fee-market rules.
import { Address } from "@ethereumjs/util";
import { createEVM } from "@ethereumjs/evm";
import { EvmError } from "./errors.js";
import { createTestnetCommon } from "./engine.js";
import { TESTNET_GAS_POLICY, EVM_CHAIN_IDS } from "./params.js";
import { checkGasLimit } from "./gas.js";
import { EvmAccounts } from "./state.js";
import { createEvmAccountsStateManager } from "./state-manager.js";
import { applyTransferEntry, assertNonce, decodeEvmEntry, INTRINSIC_GAS } from "./transfer.js";
import { evmGasFee } from "../econ/fee-policy.js";

export const MAX_INITCODE_SIZE = 49_152; // EIP-3860: 2 * MAX_CODE_SIZE (24576)
export const INITCODE_WORD_GAS = 2n; // EIP-3860: 2 gas per 32-byte word
export const TX_BASE_GAS = 21_000n;
export const CREATE_BASE_GAS = 32_000n;
export const ACCESS_LIST_ADDRESS_GAS = 2_400n;
export const ACCESS_LIST_STORAGE_KEY_GAS = 1_900n;

const hexOf = (bytes) => "0x" + Buffer.from(bytes).toString("hex");

function byteLengthOfHex(hex) {
  return hex === "0x" ? 0 : (hex.length - 2) / 2;
}

// Intrinsic gas including calldata, access list, creation base, and EIP-3860 initcode words.
export function intrinsicGasOf(decoded) {
  let gas = TX_BASE_GAS;
  if (decoded.to === null) gas += CREATE_BASE_GAS;
  const dataHex = decoded.data === "0x" ? "" : decoded.data.slice(2);
  for (let i = 0; i < dataHex.length; i += 2) {
    gas += dataHex[i] === "0" && dataHex[i + 1] === "0" ? 4n : 16n;
  }
  for (const entry of decoded.accessList ?? []) {
    gas += ACCESS_LIST_ADDRESS_GAS;
    gas += ACCESS_LIST_STORAGE_KEY_GAS * BigInt(entry.storageKeys?.length ?? 0);
  }
  if (decoded.to === null) {
    const words = (BigInt(byteLengthOfHex(decoded.data)) + 31n) / 32n;
    gas += INITCODE_WORD_GAS * words;
  }
  return gas;
}

function normalizeLog(log) {
  if (Array.isArray(log)) {
    const [address, topics, data] = log;
    return {
      address: (typeof address === "string" ? address : hexOf(address)).toLowerCase(),
      topics: (topics ?? []).map((topic) => (typeof topic === "string" ? topic : hexOf(topic)).toLowerCase()),
      data: typeof data === "string" ? data : hexOf(data ?? new Uint8Array(0)),
    };
  }
  return {
    address: (typeof log.address === "string" ? log.address : hexOf(log.address)).toLowerCase(),
    topics: (log.topics ?? []).map((topic) => (typeof topic === "string" ? topic : hexOf(topic)).toLowerCase()),
    data: typeof log.data === "string" ? log.data : hexOf(log.data ?? new Uint8Array(0)),
  };
}

function selfdestructedKeys(execResult) {
  const map = execResult.selfdestruct;
  if (!map) return [];
  const keys = typeof map.keys === "function" ? [...map.keys()] : Object.keys(map);
  return keys.map((key) => (typeof key === "string" ? key : hexOf(key)).toLowerCase());
}

// Read-only simulation for eth_call and eth_estimateGas on contract calls and creation.
// Runs on a clone of the accounts, never changes nonce or balance, and charges no fee.
// Returns { success, gasUsed, gasRequired, returnValue, logs, contractAddress, error }.
export async function simulateEvmCall(accounts, { from, to = null, value = 0n, data = "0x", gasLimit, chainId = EVM_CHAIN_IDS.testnet }) {
  if (to !== null && (typeof to !== "string" || !/^0x[0-9a-f]{40}$/.test(to))) {
    throw new EvmError("BAD_ADDRESS", "recipient must be a valid EVM address");
  }
  if (typeof from !== "string" || !/^0x[0-9a-f]{40}$/.test(from)) {
    throw new EvmError("BAD_ADDRESS", "sender must be a valid EVM address");
  }
  if (typeof value !== "bigint" || value < 0n) throw new EvmError("BAD_VALUE", "value must be a non-negative BigInt");
  if (typeof data !== "string" || !/^0x([0-9a-f]{2})*$/.test(data)) {
    throw new EvmError("BAD_DATA", "data must be 0x-prefixed lowercase even-length hex");
  }
  if (to === null && (data.length - 2) / 2 > MAX_INITCODE_SIZE) {
    throw new EvmError("INITCODE_TOO_LARGE", `initcode is larger than ${MAX_INITCODE_SIZE} bytes`);
  }
  const decoded = { to, data, accessList: [] };
  const intrinsic = intrinsicGasOf(decoded);
  if (gasLimit < intrinsic) throw new EvmError("GAS_TOO_LOW", `gas limit ${gasLimit} is below intrinsic gas ${intrinsic}`);
  checkGasLimit(gasLimit, TESTNET_GAS_POLICY);
  const work = accounts.clone();
  if (value > work.get(from).balance) {
    throw new EvmError("INSUFFICIENT_BALANCE", "balance is below the transferred value");
  }
  const adapter = createEvmAccountsStateManager(work);
  const evm = await createEVM({ common: createTestnetCommon(chainId), stateManager: adapter });
  const fromAddress = new Address(Buffer.from(from.slice(2), "hex"));
  let result;
  try {
    result = await evm.runCall({
      caller: fromAddress,
      origin: fromAddress,
      to: to === null ? undefined : new Address(Buffer.from(to.slice(2), "hex")),
      value,
      data: data === "0x" ? new Uint8Array(0) : Uint8Array.from(Buffer.from(data.slice(2), "hex")),
      gasLimit: gasLimit - intrinsic,
      gasPrice: TESTNET_GAS_POLICY.gasPriceBase,
    });
  } catch (error) {
    if (error instanceof EvmError) throw error;
    throw new EvmError("EVM_EXECUTION_FAILED", error?.message ?? "EVM execution failed");
  }
  const exec = result.execResult;
  const succeeded = exec.exceptionError === undefined;
  const refund = exec.gasRefund ?? 0n;
  const gasBeforeRefund = intrinsic + exec.executionGasUsed;
  let gasUsed = gasBeforeRefund;
  if (refund > 0n) {
    const cap = gasUsed / 5n;
    gasUsed -= refund > cap ? cap : refund;
  }
  const selfdestructed = selfdestructedKeys(exec);
  const logs = (exec.logs ?? []).map(normalizeLog);
  return {
    success: succeeded,
    gasUsed,
    gasRequired: gasBeforeRefund,
    returnValue: exec.returnValue ? hexOf(exec.returnValue) : "0x",
    logs,
    contractAddress: result.createdAddress ? result.createdAddress.toString().toLowerCase() : null,
    selfdestructed,
    error: succeeded ? null : (exec.exceptionError?.error ?? "execution failed"),
  };
}

// Applies one entry to `accounts`. On any validation error or EVM failure the original
// accounts are unchanged except for a valid transaction that reverted: its nonce and fee
// still apply, as on Ethereum. Returns a receipt-shaped execution result.
export async function applyEvmEntry(accounts, entry, chainId, baseFee = TESTNET_GAS_POLICY.gasPriceBase) {
  // Check the EIP-3860 initcode ceiling before signature recovery: the tx library also
  // refuses oversized creation payloads, and the node needs the explicit printed code.
  if (entry !== null && typeof entry === "object" && (entry.to === null || entry.to === undefined) &&
      typeof entry.data === "string" && /^0x[0-9a-f A-F]*$/.test(entry.data) &&
      (entry.data.length - 2) / 2 > MAX_INITCODE_SIZE) {
    throw new EvmError("INITCODE_TOO_LARGE", `initcode is larger than ${MAX_INITCODE_SIZE} bytes`);
  }
  const decoded = decodeEvmEntry(entry, chainId, baseFee);
  const intrinsic = intrinsicGasOf(decoded);
  if (decoded.to === null && byteLengthOfHex(decoded.data) > MAX_INITCODE_SIZE) {
    throw new EvmError("INITCODE_TOO_LARGE", `initcode is larger than ${MAX_INITCODE_SIZE} bytes`);
  }
  if (decoded.gasLimit < intrinsic) {
    throw new EvmError("GAS_TOO_LOW", `gas limit ${decoded.gasLimit} is below intrinsic gas ${intrinsic}`);
  }
  checkGasLimit(decoded.gasLimit, TESTNET_GAS_POLICY);
  assertNonce(accounts, decoded.sender, entry.nonce);

  // A call with empty calldata to an account that has code is NOT a plain transfer:
  // it must execute the contract's fallback path.
  const isPlainTransfer = decoded.to !== null && decoded.data === "0x" &&
    (decoded.accessList?.length ?? 0) === 0 && accounts.codeOf(decoded.to) === "0x";
  if (isPlainTransfer) {
    const result = applyTransferEntry(accounts, entry, chainId, baseFee);
    return {
      ...result,
      type: decoded.type,
      status: 1,
      gasUsed: INTRINSIC_GAS,
      intrinsicGas: INTRINSIC_GAS,
      logs: [],
      contractAddress: null,
      selfdestructed: [],
    };
  }

  const upfront = decoded.value + decoded.gasLimit * decoded.effectiveGasPrice;
  if (accounts.get(decoded.sender).balance < upfront) {
    throw new EvmError("INSUFFICIENT_BALANCE", "balance is below value plus the maximum gas fee");
  }

  // Execute on a clone, then replace the caller's state only after the result is final.
  // A bad entry or an internal engine error therefore cannot leave partial state behind.
  const work = accounts.clone();
  const adapter = createEvmAccountsStateManager(work);
  const evm = await createEVM({ common: createTestnetCommon(chainId), stateManager: adapter });
  const executionGasLimit = decoded.gasLimit - intrinsic;
  let result;
  try {
    result = await evm.runCall({
      caller: new Address(Buffer.from(decoded.sender.slice(2), "hex")),
      origin: new Address(Buffer.from(decoded.sender.slice(2), "hex")),
      to: decoded.to === null ? undefined : new Address(Buffer.from(decoded.to.slice(2), "hex")),
      value: decoded.value,
      data: decoded.data === "0x" ? new Uint8Array(0) : Uint8Array.from(Buffer.from(decoded.data.slice(2), "hex")),
      gasLimit: executionGasLimit,
      gasPrice: decoded.effectiveGasPrice,
    });
  } catch (error) {
    if (error instanceof EvmError) throw error;
    throw new EvmError("EVM_EXECUTION_FAILED", error?.message ?? "EVM execution failed");
  }

  const exec = result.execResult;
  const succeeded = exec.exceptionError === undefined;
  let gasUsed = intrinsic + exec.executionGasUsed;
  const refund = exec.gasRefund ?? 0n;
  if (refund > 0n) {
    const cap = gasUsed / 5n;
    gasUsed -= refund > cap ? cap : refund;
  }
  const fee = evmGasFee(gasUsed, decoded.effectiveGasPrice);

  // SELFDESTRUCT on this Testnet follows the pre-Cancun (Shanghai) rule: the account is
  // marked during execution and deleted at the end of the transaction. No Cancun EIP-6780.
  const deleted = selfdestructedKeys(exec);
  for (const address of deleted) work.deleteAccount(address);

  // Charge the execution fee only after execution. Upfront balance was checked above.
  work.debit(decoded.sender, fee);
  accounts.replaceFrom(work);

  const logs = (exec.logs ?? []).map(normalizeLog);
  return {
    sender: decoded.sender,
    fee,
    effectiveGasPrice: decoded.effectiveGasPrice,
    baseFee: decoded.baseFee,
    type: decoded.type,
    status: succeeded ? 1 : 0,
    gasUsed,
    intrinsicGas: intrinsic,
    logs,
    contractAddress: result.createdAddress ? result.createdAddress.toString().toLowerCase() : null,
    selfdestructed: deleted,
    error: succeeded ? null : (exec.exceptionError?.error ?? "execution failed"),
    returnValue: exec.returnValue ? hexOf(exec.returnValue) : "0x",
  };
}

