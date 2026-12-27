// B36: deterministic EVM compatibility tests (Shanghai minimum, contracts, gas, nonce, atomicity, separation).
import { test } from "node:test";
import assert from "node:assert/strict";
import { EvmAccounts } from "../evm/state.js";
import { EvmError } from "../evm/errors.js";
import { signTransfer } from "../evm/tx.js";
import { applyEvmEntry, MAX_INITCODE_SIZE } from "../evm/execute.js";
import { INTRINSIC_GAS } from "../evm/transfer.js";
import { isEvmAddress, evmLedgerKey } from "../evm/accounts.js";
import { isValidAddress } from "../js/ledger.js";
import { BASE_PER_SNN, EVM_CHAIN_IDS, TESTNET_GAS_POLICY } from "../evm/params.js";

const KEY1 = new Uint8Array(32);
KEY1[31] = 1;
const SENDER = "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf";
const OTHER = "0x1111111111111111111111111111111111111111";
const BENEFICIARY = "0x" + "22".repeat(20);
const GAS = TESTNET_GAS_POLICY.gasPriceBase;

const bytesHex = (bytes) => "0x" + Buffer.from(bytes).toString("hex");

function entryFrom(tx) {
  const entry = {
    nonce: tx.nonce.toString(),
    gasLimit: tx.gasLimit.toString(),
    to: tx.to === undefined ? null : tx.to.toString().toLowerCase(),
    value: tx.value.toString(),
    v: tx.v.toString(),
    r: tx.r.toString(),
    s: tx.s.toString(),
  };
  const data = bytesHex(tx.data);
  if (data !== "0x") entry.data = data;
  return entry;
}

function accountsWith(balance = 100n * BASE_PER_SNN) {
  return EvmAccounts.fromAllocations({ [SENDER]: balance.toString() });
}

async function send(accounts, opts = {}) {
  const tx = signTransfer({
    privateKey: KEY1,
    nonce: accounts.get(SENDER).nonce,
    gasLimit: 1_000_000n,
    value: 0n,
    chainId: EVM_CHAIN_IDS.testnet,
    ...opts,
  });
  const entry = entryFrom(tx);
  const result = await applyEvmEntry(accounts, entry, EVM_CHAIN_IDS.testnet);
  return { entry, result, tx };
}

// EIP-3860-compatible deployment initcode: copies the runtime out of the initcode and returns it.
// Prefix is 11 bytes (0x0b): PUSH1 len DUP1 PUSH1 11 PUSH1 0 CODECOPY PUSH1 0 RETURN.
function initcodeFor(runtimeHex) {
  const runtime = runtimeHex.slice(2);
  const len = runtime.length / 2;
  assert.ok(len > 0 && len <= 255, "test runtime must fit PUSH1");
  return "0x60" + len.toString(16).padStart(2, "0") + "80" + "600b" + "6000" + "39" + "6000" + "f3" + runtime;
}

async function deploy(accounts, initcode, expectedCode = null) {
  const { result } = await send(accounts, { to: null, data: initcode });
  assert.equal(result.status, 1, "deployment must succeed");
  assert.ok(result.contractAddress, "deployment returns an address");
  assert.equal(accounts.codeOf(result.contractAddress), expectedCode ?? "0x");
  return result.contractAddress;
}

// Runtime: calldata word -> slot 0; emit LOG0 of that word (32 bytes); STOP.
const STORE_AND_LOG_RUNTIME =
  "0x" +
  "600035" + // PUSH1 0 CALLDATALOAD
  "80600055" + // DUP1 PUSH1 0 SSTORE
  "600052" + // PUSH1 0 MSTORE
  "60206000a0" + // PUSH1 32 PUSH1 0 LOG0
  "00"; // STOP

test("EVM accounts expose code, storage, deterministic MPT root, and snapshot round-trip", () => {
  const a = EvmAccounts.fromAllocations({ [SENDER]: "10" });
  a.setCode(OTHER, "0x6001600055");
  a.setStorage(OTHER, "0x" + "00".repeat(31) + "01", "0x" + "00".repeat(31) + "2a");
  const root = a.root();
  assert.match(root, /^0x[0-9a-f]{64}$/);
  assert.deepEqual(a.clone().root(), root);
  assert.equal(EvmAccounts.fromSnapshot(a.toJSON()).root(), root);
  assert.equal(a.getStorage(OTHER, "0x01"), "0x" + "00".repeat(31) + "2a");
  a.setStorage(OTHER, "0x01", "0x" + "00".repeat(32));
  assert.notEqual(a.root(), root);
});

test("deploy, call, store, emit logs, and result fields are deterministic", async () => {
  const a = accountsWith();
  const address = await deploy(a, initcodeFor(STORE_AND_LOG_RUNTIME), STORE_AND_LOG_RUNTIME);
  const callData = "0x" + "00".repeat(31) + "07";
  const { result } = await send(a, { to: address, data: callData });
  assert.equal(result.status, 1);
  assert.equal(a.getStorage(address, "0x00"), "0x" + "00".repeat(31) + "07");
  assert.equal(result.logs.length, 1);
  assert.equal(result.logs[0].address, address);
  assert.equal(result.logs[0].data, "0x" + "00".repeat(31) + "07");
  assert.deepEqual(result.logs[0].topics, []);
  assert.ok(result.gasUsed > INTRINSIC_GAS);
  assert.equal(result.contractAddress, null);
  assert.equal(result.type, 0);

  const b = accountsWith();
  const addressB = await deploy(b, initcodeFor(STORE_AND_LOG_RUNTIME), STORE_AND_LOG_RUNTIME);
  const rerun = await send(b, { to: addressB, data: callData });
  assert.equal(addressB, address);
  assert.equal(b.root(), a.root());
  assert.deepEqual(rerun.result.logs, result.logs);
  assert.equal(rerun.result.gasUsed, result.gasUsed);
});

test("PUSH0, CHAINID, and SELFBALANCE execute on Shanghai", async () => {
  // PUSH0 POP; CHAINID PUSH1 0 SSTORE; SELFBALANCE PUSH1 1 SSTORE; STOP
  const bytecode = "0x5f50" + "46" + "600055" + "47" + "600155" + "00";
  const a = accountsWith();
  const address = await deploy(a, initcodeFor(bytecode), bytecode);
  const { result } = await send(a, { to: address });
  assert.equal(result.status, 1);
  assert.equal(BigInt(a.getStorage(address, "0x00")), BigInt(EVM_CHAIN_IDS.testnet));
  assert.equal(BigInt(a.getStorage(address, "0x01")), 0n);
});

test("MCOPY (Cancun 0x5e) is rejected as an invalid opcode", async () => {
  // PUSH1 0 PUSH1 0 PUSH1 0 MCOPY STOP
  const bytecode = "0x6000600060005e00";
  const a = accountsWith();
  const address = await deploy(a, initcodeFor(bytecode), bytecode);
  const { result } = await send(a, { to: address });
  assert.equal(result.status, 0);
  assert.equal(result.error, "invalid opcode");
  assert.equal(result.gasUsed, 1_000_000n);
});

test("REVERT rolls back contract state and logs but still consumes gas and advances nonce", async () => {
  // SSTORE(0, 1); LOG0(0, 0); PUSH1 0 PUSH1 0 REVERT
  const bytecode = "0x6001600055" + "60006000a0" + "60006000fd";
  const a = accountsWith();
  const address = await deploy(a, initcodeFor(bytecode), bytecode);
  const beforeNonce = a.get(SENDER).nonce;
  const { result } = await send(a, { to: address, gasLimit: 200_000n });
  assert.equal(result.status, 0);
  assert.equal(result.logs.length, 0);
  assert.equal(result.gasUsed > INTRINSIC_GAS, true);
  assert.equal(result.gasUsed < 200_000n, true);
  assert.equal(a.get(SENDER).nonce, beforeNonce + 1);
  assert.equal(a.getStorage(address, "0x00"), "0x" + "00".repeat(32));
});

test("value transfer to a contract is reverted on failure and kept on success", async () => {
  // PUSH1 0 CALLDATALOAD PUSH1 1 EQ PUSH1 10 JUMPI STOP JUMPDEST PUSH1 0 PUSH1 0 REVERT
  const bytecode = "0x" + Buffer.from([
    0x60, 0x00, 0x35, 0x60, 0x01, 0x14, // calldata word == 1
    0x60, 0x0a, 0x57, // PUSH1 10 JUMPI
    0x00, // STOP
    0x5b, 0x60, 0x00, 0x60, 0x00, 0xfd, // JUMPDEST; PUSH1 0 PUSH1 0 REVERT
  ]).toString("hex");
  const a = accountsWith();
  const address = await deploy(a, initcodeFor(bytecode), bytecode);
  const before = a.get(address).balance;
  const fail = await send(a, { to: address, value: 5n * BASE_PER_SNN, data: "0x" + "00".repeat(31) + "01", gasLimit: 200_000n });
  assert.equal(fail.result.status, 0);
  assert.equal(a.get(address).balance, before);
  const ok = await send(a, { to: address, value: 5n * BASE_PER_SNN, data: "0x" + "00".repeat(31) + "02" });
  assert.equal(ok.result.status, 1);
  assert.equal(a.get(address).balance, before + 5n * BASE_PER_SNN);
});

test("strict sequential nonce: stale and future nonces have printed error codes", async () => {
  const a = accountsWith();
  await send(a, { to: OTHER, value: BASE_PER_SNN });
  const stale = signTransfer({ privateKey: KEY1, nonce: 0, gasLimit: INTRINSIC_GAS, to: OTHER, value: BASE_PER_SNN, chainId: EVM_CHAIN_IDS.testnet });
  await assert.rejects(applyEvmEntry(a, entryFrom(stale), EVM_CHAIN_IDS.testnet), (err) => err instanceof EvmError && err.code === "NONCE_TOO_LOW");
  const future = signTransfer({ privateKey: KEY1, nonce: 5, gasLimit: INTRINSIC_GAS, to: OTHER, value: BASE_PER_SNN, chainId: EVM_CHAIN_IDS.testnet });
  await assert.rejects(applyEvmEntry(a, entryFrom(future), EVM_CHAIN_IDS.testnet), (err) => err instanceof EvmError && err.code === "NONCE_TOO_HIGH");
  assert.equal(a.get(SENDER).nonce, 1);
});

test("exact fee uses econ/fee-policy.js and value is conserved", async () => {
  const a = accountsWith();
  const initial = a.get(SENDER).balance;
  const { result } = await send(a, { to: OTHER, value: 3n * BASE_PER_SNN });
  assert.equal(result.gasUsed, INTRINSIC_GAS);
  assert.equal(result.fee, INTRINSIC_GAS * GAS);
  assert.equal(a.get(OTHER).balance, 3n * BASE_PER_SNN);
  assert.equal(a.get(SENDER).balance, initial - 3n * BASE_PER_SNN - result.fee);
});

test("EIP-3860 rejects oversized initcode and charges 2 gas per word", async () => {
  const a = accountsWith();
  const oversized = "0x" + "00".repeat(MAX_INITCODE_SIZE + 1);
  await assert.rejects(
    applyEvmEntry(a, { nonce: "0", gasLimit: "1000000", to: null, value: "0", v: "37", r: "1", s: "1", data: oversized }, EVM_CHAIN_IDS.testnet),
    (err) => err instanceof EvmError && err.code === "INITCODE_TOO_LARGE",
  );
  assert.equal(a.get(SENDER).nonce, 0);
  // 64 bytes of zero initcode = 2 words = 4 gas; plus 32000 creation base and calldata zeros.
  const init = "0x" + "00".repeat(64);
  const { result } = await send(a, { to: null, data: init });
  assert.equal(result.status, 1);
  const expectedIntrinsic = 21_000n + 32_000n + 64n * 4n + 4n;
  assert.equal(result.intrinsicGas, expectedIntrinsic);
  assert.equal(result.gasUsed, expectedIntrinsic);
});

test("SELFDESTRUCT deletes the account at end of transaction on Shanghai", async () => {
  // PUSH20 beneficiary SELFDESTRUCT
  const runtime = "0x73" + BENEFICIARY.slice(2) + "ff";
  const a = accountsWith();
  const address = await deploy(a, initcodeFor(runtime), runtime);
  assert.equal(a.has(address), true);
  const { result } = await send(a, { to: address });
  assert.equal(result.status, 1);
  assert.deepEqual(result.selfdestructed, [address]);
  assert.equal(a.has(address), false);
  assert.equal(a.codeOf(address), "0x");
});

test("selfdestruct created in the same transaction is also removed at end of transaction", async () => {
  // Initcode itself executes PUSH20 beneficiary SELFDESTRUCT.
  const initcode = "0x73" + BENEFICIARY.slice(2) + "ff";
  const a = accountsWith();
  const before = a.get(BENEFICIARY).balance;
  const { result } = await send(a, { to: null, data: initcode, value: BASE_PER_SNN });
  assert.equal(result.status, 1);
  assert.ok(result.contractAddress);
  assert.equal(a.has(result.contractAddress), false);
  assert.equal(a.get(BENEFICIARY).balance, before + BASE_PER_SNN);
});

test("out-of-gas is clean: no state change, nonce advances, gas consumed", async () => {
  // JUMPDEST PUSH1 0 JUMP
  const runtime = "0x5b600056";
  const a = accountsWith();
  const address = await deploy(a, initcodeFor(runtime), runtime);
  const before = a.get(address);
  const { result } = await send(a, { to: address, gasLimit: 100_000n });
  assert.equal(result.status, 0);
  assert.equal(result.error, "out of gas");
  assert.equal(result.gasUsed, 100_000n);
  assert.deepEqual(a.get(address), before);
});

test("internal call updates another contract and reverts atomically when caller reverts", async () => {
  const calleeCode = "0x60003560005500"; // calldata word -> slot 0; STOP
  // Caller: mem[0] = calldata word; CALL(gas, callee, 0, 0, 32, 0, 0); POP;
  //         if calldata word == 2 jump to STOP; else REVERT(0, 0); JUMPDEST STOP.
  const a = accountsWith();
  const callee = await deploy(a, initcodeFor(calleeCode), calleeCode);
  const prefix = [
    0x60, 0x00, 0x35, 0x60, 0x00, 0x52, // CALLDATALOAD(0) -> MSTORE(0)
    0x60, 0x00, 0x60, 0x00, 0x60, 0x20, 0x60, 0x00, 0x60, 0x00, // outSize, outOff, inSize, inOff, value
    0x73, ...Buffer.from(callee.slice(2), "hex"), // PUSH20 callee
    0x5a, 0xf1, 0x50, // GAS CALL POP
    0x60, 0x00, 0x35, 0x60, 0x02, 0x14, // CALLDATALOAD(0) == 2
  ];
  const batch = [
    0x60, 0x00, 0x57, // PUSH1 stopPos JUMPI (patched below)
    0x60, 0x00, 0x60, 0x00, 0xfd, // PUSH1 0 PUSH1 0 REVERT
    0x5b, 0x00, // JUMPDEST STOP
  ];
  const stopPos = prefix.length + batch.length - 2;
  batch[1] = stopPos;
  const callerCode = bytesHex([...prefix, ...batch]);
  const caller = await deploy(a, initcodeFor(callerCode), callerCode);

  const ok = await send(a, { to: caller, data: "0x" + "00".repeat(31) + "02", gasLimit: 500_000n });
  assert.equal(ok.result.status, 1);
  assert.equal(a.getStorage(callee, "0x00"), "0x" + "00".repeat(31) + "02");

  const fail = await send(a, { to: caller, data: "0x" + "00".repeat(31) + "03", gasLimit: 500_000n });
  assert.equal(fail.result.status, 0);
  assert.equal(a.getStorage(callee, "0x00"), "0x" + "00".repeat(31) + "02");
});

test("invalid entries throw printed codes and leave state unchanged", async () => {
  const a = accountsWith(0n);
  const before = a.root();
  const tx = signTransfer({ privateKey: KEY1, nonce: 0, gasLimit: INTRINSIC_GAS, to: OTHER, value: BASE_PER_SNN, chainId: EVM_CHAIN_IDS.testnet });
  const entry = entryFrom(tx);
  await assert.rejects(applyEvmEntry(a, entry, EVM_CHAIN_IDS.testnet), (err) => err instanceof EvmError && err.code === "INSUFFICIENT_BALANCE");
  assert.equal(a.root(), before);
  await assert.rejects(applyEvmEntry(a, { ...entry, data: "0x" }, EVM_CHAIN_IDS.testnet), (err) => err instanceof EvmError && err.code === "BAD_DATA");
  assert.equal(a.root(), before);
});

test("EVM address space is independent from SNN ledger addresses and never mints value", async () => {
  // SNN addresses are snn1..., EVM addresses are 0x + 40 hex. Neither parser accepts the other.
  const snnAddress = "snn1" + "ab".repeat(20);
  assert.equal(isValidAddress(snnAddress), true);
  assert.equal(isEvmAddress(snnAddress), false);
  const evmAddress = "0x" + "ab".repeat(20);
  assert.equal(isEvmAddress(evmAddress), true);
  assert.equal(isValidAddress(evmAddress), false);
  assert.equal(evmLedgerKey(evmAddress), "evm:" + evmAddress);
  const a = accountsWith();
  assert.throws(() => a.credit(snnAddress, 1n), (err) => err instanceof EvmError && err.code === "BAD_ADDRESS");
  const senderBefore = a.get(SENDER).balance;
  const { result } = await send(a, { to: OTHER, value: 7n * BASE_PER_SNN });
  assert.equal(a.get(OTHER).balance, 7n * BASE_PER_SNN);
  assert.equal(a.get(SENDER).balance + a.get(OTHER).balance, senderBefore - result.fee);
});
