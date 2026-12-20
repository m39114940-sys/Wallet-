import test from "node:test";
import assert from "node:assert/strict";
import { vrfProve, vrfPublicKey } from "../chain/vrf.js";
import { committeeVrfInput, verifyCommitteeRandomness } from "../node/verified-committee-randomness.js";

const secret = "c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7";
const scope = {
  chainId: "snn-testnet",
  committeePurpose: "block-vote",
  epoch: 8,
  candidateSetCommitment: "a".repeat(64),
};

test("verifies committee VRF against chain, purpose, epoch and candidate commitment", () => {
  const alpha = committeeVrfInput(scope);
  const proof = vrfProve(secret, alpha);
  const seed = verifyCommitteeRandomness({ scope, publicKey: vrfPublicKey(secret), proof });
  assert.match(seed, /^[0-9a-f]{64}$/);
});

test("rejects a proof replayed against another chain, purpose, epoch or candidate set", () => {
  const proof = vrfProve(secret, committeeVrfInput(scope));
  const base = { publicKey: vrfPublicKey(secret), proof };
  for (const changed of [
    { ...scope, chainId: "snn-mainnet" },
    { ...scope, committeePurpose: "transaction-vote" },
    { ...scope, epoch: 9 },
    { ...scope, candidateSetCommitment: "b".repeat(64) },
  ]) {
    assert.throws(() => verifyCommitteeRandomness({ scope: changed, ...base }), /COMMITTEE_VRF_PROOF_INVALID/);
  }
});

test("rejects malformed proof and candidate commitment", () => {
  assert.throws(() => verifyCommitteeRandomness({
    scope, publicKey: vrfPublicKey(secret), proof: "bad",
  }), /COMMITTEE_VRF_PROOF_FORMAT_INVALID/);
  assert.throws(() => committeeVrfInput({ ...scope, candidateSetCommitment: "bad" }), /COMMITTEE_VRF_SCOPE_INVALID/);
});


test("rejects accessor-backed VRF scope and request records without invoking getters", () => {
  let invoked = false;
  const hostileScope = { ...scope };
  Object.defineProperty(hostileScope, "epoch", {
    enumerable: true,
    get() { invoked = true; throw new Error("getter executed"); },
  });
  assert.throws(() => committeeVrfInput(hostileScope), /COMMITTEE_VRF_SCOPE_INVALID/);
  const hostileRequest = { scope, publicKey: vrfPublicKey(secret), proof: "0".repeat(160) };
  Object.defineProperty(hostileRequest, "proof", {
    enumerable: true,
    get() { invoked = true; throw new Error("getter executed"); },
  });
  assert.throws(() => verifyCommitteeRandomness(hostileRequest), /COMMITTEE_VRF_INPUT_INVALID/);
  assert.equal(invoked, false);
});
