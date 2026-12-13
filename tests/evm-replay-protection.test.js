// Block execution refuses pre-EIP-155 (v = 27/28) transfers, even when a proposer
// puts one in a block directly without going through eth_sendRawTransaction.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createLegacyTx } from "@ethereumjs/tx";
import { Common, Mainnet, Hardfork } from "@ethereumjs/common";
import { applyTransferEntry, INTRINSIC_GAS } from "../evm/transfer.js";
import { EVM_CHAIN_IDS, TESTNET_GAS_POLICY, BASE_PER_SNN } from "../evm/params.js";
import { signTransfer } from "../evm/tx.js";

const KEY = new Uint8Array(32);
KEY[31] = 1;
const SENDER = "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf";
const TO = "0x1111111111111111111111111111111111111111";

function accounts() {
  const balances = new Map([[SENDER, 10n * BASE_PER_SNN]]);
  const nonces = new Map();
  return {
    balances,
    get: (a) => ({ nonce: String(nonces.get(a) ?? 0), balance: String(balances.get(a) ?? 0n) }),
    debit: (a, v) => balances.set(a, (balances.get(a) ?? 0n) - v),
    bumpNonce: (a) => nonces.set(a, (nonces.get(a) ?? 0) + 1),
    credit: (a, v) => balances.set(a, (balances.get(a) ?? 0n) + v),
  };
}

const entryOf = (tx) => ({
  nonce: tx.nonce.toString(), gasLimit: tx.gasLimit.toString(), to: tx.to.toString().toLowerCase(),
  value: tx.value.toString(), v: tx.v.toString(), r: tx.r.toString(), s: tx.s.toString(),
});

test("an unprotected v=27/28 transfer is refused at block execution and changes no state", () => {
  const tx = createLegacyTx(
    { nonce: 0n, gasPrice: TESTNET_GAS_POLICY.gasPriceBase, gasLimit: INTRINSIC_GAS, to: Uint8Array.from(Buffer.from(TO.slice(2), "hex")), value: 1n },
    { common: new Common({ chain: Mainnet, hardfork: Hardfork.TangerineWhistle }) },
  ).sign(KEY);
  assert.ok(tx.v === 27n || tx.v === 28n);
  const state = accounts();
  assert.throws(() => applyTransferEntry(state, entryOf(tx), EVM_CHAIN_IDS.testnet), { code: "UNPROTECTED_SIGNATURE" });
  assert.equal(state.balances.get(SENDER), 10n * BASE_PER_SNN);
  for (const v of ["27", "28"]) {
    assert.throws(() => applyTransferEntry(accounts(), { ...entryOf(tx), v }, EVM_CHAIN_IDS.testnet), { code: "UNPROTECTED_SIGNATURE" });
  }
});

test("a chain-bound EIP-155 transfer still executes", () => {
  const tx = signTransfer({ privateKey: KEY, nonce: 0, gasLimit: INTRINSIC_GAS, to: TO, value: BASE_PER_SNN });
  const state = accounts();
  applyTransferEntry(state, entryOf(tx), EVM_CHAIN_IDS.testnet);
  assert.equal(state.balances.get(TO), BASE_PER_SNN);
});
