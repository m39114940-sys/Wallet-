// Piece 25 conformance fixtures: fixed validator seeds, fixed EVM sender key,
// fixed genesis timestamp, and wallet-style legacy/typed payload builders.
// No randomness, timers, wall-clock values, network calls, or external RPC.
import { createLegacyTx, createFeeMarket1559Tx, createAccessList2930Tx } from "@ethereumjs/tx";
import { createPrivateKey, createPublicKey } from "node:crypto";
import { RLP } from "@ethereumjs/rlp";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { createGenesisConfig, voteMessage } from "../chain/core.js";
import { signText } from "../chain/crypto.js";
import { createTestnetCommon } from "../evm/engine.js";
import { BASE_PER_SNN, EVM_CHAIN_IDS, TESTNET_GAS_POLICY } from "../evm/params.js";

export const FIXED_GENESIS_TS = 1_700_000_000_000;
export const EASY_TARGET = "0000" + "f".repeat(60);
export const TESTNET_ID = Number(EVM_CHAIN_IDS.testnet);
export const GAS = TESTNET_GAS_POLICY.gasPriceBase;
export const SENDER = "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf";
export const RECIPIENT = "0x1111111111111111111111111111111111111111";
export const KEY1 = new Uint8Array(32);
KEY1[31] = 1;
export const TOPIC = "0x" + "ab".repeat(32);
export const ZERO_WORD = "0x" + "00".repeat(32);
export const WORD_7 = "0x" + "00".repeat(31) + "07";
export const WORD_9 = "0x" + "00".repeat(31) + "09";

export const bytesHex = (bytes) => "0x" + Buffer.from(bytes).toString("hex");
export const bytesFromHex = (hex) => Uint8Array.from(Buffer.from(hex.slice(2), "hex"));
export const blockTimestamp = (height) => FIXED_GENESIS_TS + height * 1000;

// Fixed Ed25519 keys derived from fixed 32-byte seeds. The 12-byte PKCS#8 prefix
// is the standard Ed25519 PrivateKeyInfo header; the SPKI DER ends in the raw key.
const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
function fixedValidatorKey(seedByte) {
  const seed = Buffer.alloc(32, 0);
  seed[31] = seedByte;
  const der = Buffer.concat([PKCS8_ED25519_PREFIX, seed]);
  const privateKey = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  const publicDer = createPublicKey(privateKey).export({ format: "der", type: "spki" });
  return { privateKeyDer: der.toString("hex"), publicKey: Buffer.from(publicDer.subarray(publicDer.length - 32)).toString("hex") };
}
export const VALIDATORS = [1, 2, 3, 4].map(fixedValidatorKey);

export function makeGenesis(chainId = "snn-piece25-conformance", overrides = {}) {
  return createGenesisConfig({
    chainId,
    timestamp: FIXED_GENESIS_TS,
    allocations: [],
    validators: VALIDATORS.map((key) => ({ publicKey: key.publicKey, stake: "1000000000" })),
    maxShareBps: 4000,
    rules: "hybrid-v1",
    powTarget: EASY_TARGET,
    stateRootV1: true,
    evmChainId: TESTNET_ID,
    evmAllocations: { [SENDER]: (1000n * BASE_PER_SNN).toString() },
    ...overrides,
  });
}

export async function certify(block, genesis) {
  const signatures = [];
  for (let i = 0; i < 3; i++) {
    signatures.push({
      validator: VALIDATORS[i].publicKey,
      signature: await signText(
        VALIDATORS[i].privateKeyDer,
        voteMessage(genesis.chainId, "precommit", block.height, 0, block.hash),
      ),
    });
  }
  return { ...block, certificate: { round: 0, signatures } };
}

export function rawLegacy({ nonce, to = null, data = "0x", gasLimit = 600_000n, value = 0n, gasPrice = GAS }) {
  const tx = createLegacyTx(
    {
      nonce: BigInt(nonce),
      gasPrice,
      gasLimit: BigInt(gasLimit),
      to: to === null ? undefined : bytesFromHex(to),
      value: BigInt(value),
      data: bytesFromHex(data),
    },
    { common: createTestnetCommon() },
  ).sign(KEY1);
  return bytesHex(tx.serialize());
}

export function raw1559({
  nonce,
  to = null,
  data = "0x",
  gasLimit = 600_600n,
  value = 0n,
  maxFeePerGas = GAS,
  maxPriorityFeePerGas = 0n,
  accessList = [],
  chainId = TESTNET_ID,
}) {
  const tx = createFeeMarket1559Tx(
    {
      chainId: BigInt(chainId),
      nonce: BigInt(nonce),
      maxFeePerGas,
      maxPriorityFeePerGas,
      gasLimit: BigInt(gasLimit),
      to: to === null ? undefined : bytesFromHex(to),
      value: BigInt(value),
      data: bytesFromHex(data),
      accessList,
    },
    { common: createTestnetCommon(chainId) },
  ).sign(KEY1);
  return bytesHex(tx.serialize());
}

export function raw2930({
  nonce,
  to = null,
  data = "0x",
  gasLimit = 600_600n,
  value = 0n,
  gasPrice = GAS,
  accessList = [],
  chainId = TESTNET_ID,
}) {
  const tx = createAccessList2930Tx(
    {
      chainId: BigInt(chainId),
      nonce: BigInt(nonce),
      gasPrice,
      gasLimit: BigInt(gasLimit),
      to: to === null ? undefined : bytesFromHex(to),
      value: BigInt(value),
      data: bytesFromHex(data),
      accessList,
    },
    { common: createTestnetCommon(chainId) },
  ).sign(KEY1);
  return bytesHex(tx.serialize());
}

// EIP-3860-compatible deployment initcode: copies the runtime out of the initcode and returns it.
export function initcodeFor(runtimeHex) {
  const runtime = runtimeHex.slice(2);
  const len = runtime.length / 2;
  if (!(len > 0 && len <= 255)) throw new Error("runtime must fit in one PUSH1 length");
  return "0x60" + len.toString(16).padStart(2, "0") + "80" + "600b" + "6000" + "39" + "6000" + "f3" + runtime;
}

// Runtime: calldata word -> slot 0; emit LOG1(topic TOPIC, data word); return the word.
export const STORE_AND_LOG_RUNTIME =
  "0x" +
  "600035" +
  "80600055" +
  "600052" +
  "7f" + TOPIC.slice(2) +
  "60206000a1" +
  "60206000f3";
export const REVERT_RUNTIME = "0x600160005560006000fd";
export const INVALID_RUNTIME = "0xfe";
export const INITCODE_STORE_AND_LOG = initcodeFor(STORE_AND_LOG_RUNTIME);
export const INITCODE_REVERT = initcodeFor(REVERT_RUNTIME);
export const INITCODE_INVALID = initcodeFor(INVALID_RUNTIME);

export function contractAddressOf(sender, nonce) {
  let nonceHex = nonce.toString(16);
  if (nonceHex.length % 2 !== 0) nonceHex = "0" + nonceHex;
  const nonceBytes = nonce === 0 ? new Uint8Array(0) : bytesFromHex("0x" + nonceHex);
  const hash = keccak_256(RLP.encode([bytesFromHex(sender), nonceBytes]));
  return "0x" + Buffer.from(hash.subarray(12)).toString("hex");
}
