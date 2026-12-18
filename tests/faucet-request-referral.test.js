import { test } from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { addressFromPublicKey, toHex } from "../js/signing.js";
import { faucetRequestMessage, verifyFaucetRequest } from "../node/faucet-request.js";
import {
  linkReferral,
  recordReferralTransfer,
  settleReferral,
  createReferralState,
  validateReferralParams,
} from "../node/faucet-referral.js";

const subtle = webcrypto.subtle;
const NETWORK = "snn-testnet-x";

async function account() {
  const pair = await subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const publicKey = new Uint8Array(await subtle.exportKey("raw", pair.publicKey));
  return { privateKey: pair.privateKey, publicKey, address: await addressFromPublicKey(publicKey) };
}

async function signRequest(acc, { networkId, nonce }) {
  const message = faucetRequestMessage({ networkId, address: acc.address, nonce });
  const signature = new Uint8Array(await subtle.sign("Ed25519", acc.privateKey, message));
  return { networkId, address: acc.address, nonce, expectedNonce: nonce, publicKey: toHex(acc.publicKey), signature: toHex(signature) };
}

test("a correctly signed faucet request verifies", async () => {
  const a = await account();
  assert.equal(await verifyFaucetRequest(await signRequest(a, { networkId: NETWORK, nonce: 0 })), true);
});

test("a request signed for another network is rejected (no cross-network replay)", async () => {
  const a = await account();
  const req = await signRequest(a, { networkId: "snn-other", nonce: 0 });
  assert.equal(await verifyFaucetRequest({ ...req, networkId: NETWORK }), false);
});

test("a repeated nonce or a stale nonce is rejected", async () => {
  const a = await account();
  const req = await signRequest(a, { networkId: NETWORK, nonce: 3 });
  assert.equal(await verifyFaucetRequest({ ...req, expectedNonce: 4 }), false);
});

test("a public key that does not belong to the address is rejected", async () => {
  const a = await account();
  const b = await account();
  const req = await signRequest(b, { networkId: NETWORK, nonce: 0 });
  assert.equal(await verifyFaucetRequest({ ...req, address: a.address }), false);
});

test("a signature over a different address is rejected", async () => {
  const a = await account();
  const b = await account();
  const req = await signRequest(a, { networkId: NETWORK, nonce: 0 });
  assert.equal(await verifyFaucetRequest({ ...req, address: b.address, publicKey: toHex(a.publicKey) }), false);
});

test("separator characters cannot merge two different requests", () => {
  assert.throws(() => faucetRequestMessage({ networkId: "a|b", address: "c", nonce: 0 }));
  assert.throws(() => faucetRequestMessage({ networkId: "a", address: "c\nd", nonce: 0 }));
});

test("malformed hex and wrong lengths are rejected without throwing", async () => {
  const a = await account();
  const req = await signRequest(a, { networkId: NETWORK, nonce: 0 });
  assert.equal(await verifyFaucetRequest({ ...req, signature: "zz" }), false);
  assert.equal(await verifyFaucetRequest({ ...req, publicKey: "00" }), false);
});

const PARAMS = Object.freeze({
  rewardMicro: 3_000_000n,
  minTransferMicro: 1_000_000n,
  holdBlocks: 100,
  faucetAddresses: Object.freeze(["snn1faucet"]),
});

test("referral link is one-time, never self, and not a faucet address", () => {
  let s = createReferralState();
  s = linkReferral(PARAMS, s, { referee: "snn1r", referrer: "snn1a" });
  assert.throws(() => linkReferral(PARAMS, s, { referee: "snn1r", referrer: "snn1b" }), { code: "REFERRAL_ALREADY_LINKED" });
  assert.throws(() => linkReferral(PARAMS, s, { referee: "snn1x", referrer: "snn1x" }), { code: "REFERRAL_SELF" });
  assert.throws(() => linkReferral(PARAMS, s, { referee: "snn1faucet", referrer: "snn1a" }), { code: "REFERRAL_FAUCET_ADDRESS" });
});

test("full path: activation, second transfer in hold, then one payout to the referrer", () => {
  let s = linkReferral(PARAMS, createReferralState(), { referee: "snn1r", referrer: "snn1a" });
  s = recordReferralTransfer(PARAMS, s, { from: "snn1r", to: "snn1x", units: 1_000_000n, height: 10 });
  assert.equal(s.records.snn1r.status, "pending");
  s = recordReferralTransfer(PARAMS, s, { from: "snn1r", to: "snn1y", units: 1_000_000n, height: 20 });
  assert.equal(s.records.snn1r.secondTransfer, true);
  const early = settleReferral(PARAMS, s, { referee: "snn1r", height: 50 });
  assert.equal(early.payout, null, "no payout before the hold ends");
  const done = settleReferral(PARAMS, s, { referee: "snn1r", height: 110 });
  assert.deepEqual(done.payout, { address: "snn1a", amountMicro: 3_000_000n, kind: "referral" });
  assert.equal(done.state.records.snn1r.status, "paid");
  const again = settleReferral(PARAMS, done.state, { referee: "snn1r", height: 200 });
  assert.equal(again.payout, null, "paid exactly once");
});

test("no second transfer within the hold means the reward is forfeited", () => {
  let s = linkReferral(PARAMS, createReferralState(), { referee: "snn1r", referrer: "snn1a" });
  s = recordReferralTransfer(PARAMS, s, { from: "snn1r", to: "snn1x", units: 1_000_000n, height: 10 });
  const res = settleReferral(PARAMS, s, { referee: "snn1r", height: 110 });
  assert.equal(res.payout, null);
  assert.equal(res.state.records.snn1r.status, "forfeited");
});

test("activation rejects transfers to the referrer, faucet, or below the minimum", () => {
  let s = linkReferral(PARAMS, createReferralState(), { referee: "snn1r", referrer: "snn1a" });
  s = recordReferralTransfer(PARAMS, s, { from: "snn1r", to: "snn1a", units: 5_000_000n, height: 1 });
  s = recordReferralTransfer(PARAMS, s, { from: "snn1r", to: "snn1faucet", units: 5_000_000n, height: 2 });
  s = recordReferralTransfer(PARAMS, s, { from: "snn1r", to: "snn1x", units: 999_999n, height: 3 });
  assert.equal(s.records.snn1r.status, "linked");
});

test("hold transfers cannot go back to the referee itself or the referrer", () => {
  let s = linkReferral(PARAMS, createReferralState(), { referee: "snn1r", referrer: "snn1a" });
  s = recordReferralTransfer(PARAMS, s, { from: "snn1r", to: "snn1x", units: 1_000_000n, height: 10 });
  s = recordReferralTransfer(PARAMS, s, { from: "snn1r", to: "snn1r", units: 1_000_000n, height: 11 });
  s = recordReferralTransfer(PARAMS, s, { from: "snn1r", to: "snn1a", units: 1_000_000n, height: 12 });
  assert.equal(s.records.snn1r.secondTransfer, false);
});

test("transfers after the hold window do not satisfy the condition", () => {
  let s = linkReferral(PARAMS, createReferralState(), { referee: "snn1r", referrer: "snn1a" });
  s = recordReferralTransfer(PARAMS, s, { from: "snn1r", to: "snn1x", units: 1_000_000n, height: 10 });
  s = recordReferralTransfer(PARAMS, s, { from: "snn1r", to: "snn1y", units: 1_000_000n, height: 110 });
  assert.equal(s.records.snn1r.secondTransfer, false);
});

test("referral parameters are required and validated", () => {
  assert.throws(() => validateReferralParams({ ...PARAMS, holdBlocks: undefined }), { code: "REFERRAL_PARAMS_INVALID" });
  assert.throws(() => validateReferralParams({ ...PARAMS, rewardMicro: 0n }), { code: "REFERRAL_PARAMS_INVALID" });
});
