import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { proposerFor } from "../chain/weights.js";
import {
  isVrfProposerEnabled,
  normalizeVrfProposerConfig,
  proveVrfProposer,
  verifyVrfProposerProof,
  selectProposer,
  selectVrfProposer,
} from "../consensus/vrf-proposer-policy.js";
import { vrfPublicKey } from "../chain/vrf.js";

function makeValidators(count = 4) {
  return Array.from({ length: count }, (_, i) => {
    const { privateKey } = generateKeyPairSync("ed25519");
    const der = privateKey.export({ format: "der", type: "pkcs8" });
    const secretKey = der.subarray(der.length - 32).toString("hex");
    return { id: `v${i}`, publicKey: vrfPublicKey(secretKey), secretKey, weight: BigInt(i + 1) };
  });
}

test("VRF proposer policy is off by default and reports disabled", () => {
  assert.equal(isVrfProposerEnabled(), false);
  assert.equal(isVrfProposerEnabled({}), false);
  assert.equal(isVrfProposerEnabled({ consensus: {} }), false);
  assert.deepEqual(normalizeVrfProposerConfig(), { enabled: false });
  assert.throws(() => normalizeVrfProposerConfig({ enabled: "yes" }), (e) => e.code === "VRF_PROPOSER_CONFIG_INVALID");
});

test("switch off gives a proposer sequence byte-identical to the current rule", () => {
  const weights = new Map([["a", 3n], ["b", 2n], ["c", 5n], ["d", 1n]]);
  const config = { consensus: { vrfProposer: { enabled: false } } };
  const legacy = [];
  const policy = [];
  for (let height = 1; height <= 5; height++) {
    for (let round = 0; round < 3; round++) {
      legacy.push(proposerFor(weights, height, round));
      policy.push(selectProposer(weights, height, round, config));
    }
  }
  assert.deepEqual(policy, legacy);
  assert.equal(JSON.stringify(policy), JSON.stringify(legacy));
});

test("switch on is deterministic across nodes, verifies proof, rejects tampered proof", () => {
  const validators = makeValidators(5);
  const weights = new Map(validators.map((v) => [v.publicKey, v.weight]));
  const chainId = "snn-test";
  const height = 7;
  const round = 2;
  const seed = "round-seed-123";
  const config = { consensus: { vrfProposer: { enabled: true } } };

  const proofsA = validators.map((v) => proveVrfProposer({
    secretKey: v.secretKey,
    publicKey: v.publicKey,
    chainId,
    height,
    round,
    seed,
  }));
  const proofsB = proofsA.map((p) => ({ ...p })); // second node receives the same public proofs

  const proposerA = selectVrfProposer({ candidates: proofsA, chainId, height, round, seed });
  const proposerB = selectVrfProposer({ candidates: proofsB, chainId, height, round, seed });
  assert.equal(proposerA, proposerB);
  assert.ok(validators.some((v) => v.publicKey === proposerA));

  // Every supplied proof verifies independently.
  for (const proof of proofsA) {
    assert.equal(verifyVrfProposerProof({ publicKey: proof.publicKey, proof: proof.proof, chainId, height, round, seed }), proof.output);
  }

  // Tampered proof is rejected fail-closed.
  const tampered = { ...proofsA[0], proof: proofsA[0].proof.slice(0, -1) + (proofsA[0].proof.slice(-1) === "0" ? "1" : "0") };
  assert.throws(() => verifyVrfProposerProof({ publicKey: tampered.publicKey, proof: tampered.proof, chainId, height, round, seed }));
  assert.throws(() => selectVrfProposer({ candidates: [tampered, ...proofsA.slice(1)], chainId, height, round, seed }));

  // Enabled path through selectProposer with local secret keys is deterministic.
  const viaSecretsA = selectProposer(validators, height, round, config, { chainId, height, round, seed });
  const viaSecretsB = selectProposer(validators.map((v) => ({ ...v })), height, round, config, { chainId, height, round, seed });
  assert.equal(viaSecretsA, viaSecretsB);
});

test("missing VRF proof fails closed", () => {
  const { privateKey } = generateKeyPairSync("ed25519");
  const der = privateKey.export({ format: "der", type: "pkcs8" });
  const secretKey = der.subarray(der.length - 32).toString("hex");
  const publicKey = vrfPublicKey(secretKey);
  assert.throws(() => verifyVrfProposerProof({ publicKey, chainId: "c", height: 1, round: 1, seed: "s" }), (e) => e.code === "VRF_PROPOSER_PROOF_MISSING");
  assert.throws(() => selectVrfProposer({ candidates: [{ publicKey }], chainId: "c", height: 1, round: 1, seed: "s" }), (e) => e.code === "VRF_PROPOSER_PROOF_MISSING");
});
