// PIECE 22: adversarial validator-set change tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { FinalityTracker } from "../node/consensus-finality.js";
import {
  ValidatorSetController,
  deriveEffectiveValidatorSet,
  normalizeValidatorSetPolicy,
  quorumThreshold,
  setDigest,
} from "../node/validator-set-policy.js";

const H = (label) => createHash("sha256").update(String(label)).digest("hex");
const SET_A = [
  { validator: "a1", weight: 1 },
  { validator: "a2", weight: 1 },
  { validator: "a3", weight: 1 },
  { validator: "a4", weight: 1 },
];
const SET_B = [
  { validator: "b1", weight: 1 },
  { validator: "b2", weight: 1 },
  { validator: "b3", weight: 1 },
  { validator: "b4", weight: 1 },
];
const cert = (signers, epoch = 0) => ({
  epoch,
  signatures: signers.map((validator) => ({ validator, signature: "sig" })),
});
const policyOn = { enabled: true };

test("P22 validator set: policy flag defaults OFF and invalid policy is refused", () => {
  assert.equal(normalizeValidatorSetPolicy().enabled, false);
  assert.throws(() => normalizeValidatorSetPolicy({ enabled: "yes" }), (error) => error.code === "VALIDATOR_SET_POLICY_INVALID");
  const controller = new ValidatorSetController();
  assert.throws(
    () => controller.proposeSetChange({ currentSet: SET_A, nextSet: SET_B, effectiveHeight: 2 }),
    (error) => error.code === "VALIDATOR_SET_POLICY_DISABLED",
  );
});

test("P22 validator set: set change while a height is pending finality keeps certificates bound to the producing epoch", () => {
  const finality = new FinalityTracker();
  finality.recordCommitment({
    height: 1, hash: H("a1-block"), round: 0, power: 3n, total: 4n,
    certificate: cert(["a1", "a2", "a3"]).signatures,
    validators: SET_A.map((entry) => entry.validator),
  });
  const controller = new ValidatorSetController(policyOn);
  const change = controller.proposeSetChange({
    currentSet: SET_A,
    nextSet: SET_B,
    currentEpoch: 0,
    effectiveHeight: 2,
    finality,
  });
  assert.equal(change.currentEpoch, 0);
  assert.equal(change.nextEpoch, 1);
  assert.equal(change.effectiveHeight, 2);
  assert.equal(controller.pendingChanges().length, 1);

  // Height 2 is still certified by epoch 0 validators, not by the pending set B.
  const verified = controller.verifyCertificate({ certificate: cert(["a1", "a2", "a3"], 0), epoch: 0, epochSet: SET_A });
  assert.equal(verified.power, 3n);
  assert.equal(verified.total, 4n);
  assert.equal(controller.verifyCertificate({ certificate: cert(["a1", "a2", "a3"], 0), epoch: 0, epochSet: SET_A }).certificateDigest, verified.certificateDigest);
  assert.throws(
    () => controller.verifyCertificate({ certificate: cert(["a1", "a2", "a3"], 1), epoch: 0, epochSet: SET_A }),
    (error) => error.code === "VALIDATOR_SET_CERTIFICATE_EPOCH_MISMATCH",
  );
  assert.throws(
    () => controller.verifyCertificate({ certificate: cert(["b1", "b2", "b3"], 0), epoch: 0, epochSet: SET_A }),
    (error) => error.code === "VALIDATOR_SET_SIGNER_OUTSIDE_EPOCH",
  );
  assert.throws(
    () => controller.verifyCertificate({ certificate: cert(["a1", "a2"], 0), epoch: 0, epochSet: SET_A }),
    (error) => error.code === "VALIDATOR_SET_CERTIFICATE_NO_QUORUM",
  );
});

test("P22 validator set: votes and blocks signed outside the epoch set are refused with stable codes", () => {
  const controller = new ValidatorSetController(policyOn);
  assert.equal(controller.assertVoteAllowed({ vote: { validator: "a1", epoch: 0 }, epoch: 0, epochSet: SET_A }), true);
  assert.throws(
    () => controller.assertVoteAllowed({ vote: { validator: "b1", epoch: 0 }, epoch: 0, epochSet: SET_A }),
    (error) => error.code === "VALIDATOR_SET_SIGNER_OUTSIDE_EPOCH",
  );
  assert.throws(
    () => controller.assertVoteAllowed({ vote: { validator: "a1", epoch: 1 }, epoch: 0, epochSet: SET_A }),
    (error) => error.code === "VALIDATOR_SET_EPOCH_MISMATCH",
  );
  assert.throws(
    () => controller.assertBlockSignerAllowed({ block: { proposer: "b1", epoch: 0 }, epoch: 0, epochSet: SET_A }),
    (error) => error.code === "VALIDATOR_SET_SIGNER_OUTSIDE_EPOCH",
  );
  assert.equal(controller.assertBlockSignerAllowed({ block: { proposer: "a2", epoch: 0 }, epoch: 0, epochSet: SET_A }), true);
});

test("P22 validator set: a change cannot lower quorum, and a second change while one is pending is refused", () => {
  const controller = new ValidatorSetController(policyOn);
  const smaller = [{ validator: "a1", weight: 1 }, { validator: "a2", weight: 1 }, { validator: "a3", weight: 1 }];
  assert.throws(
    () => controller.proposeSetChange({ currentSet: SET_A, nextSet: smaller, effectiveHeight: 2 }),
    (error) => error.code === "VALIDATOR_SET_QUORUM_DOWNGRADE",
  );
  const lighter = SET_A.map((entry) => ({ ...entry, weight: "1" }));
  lighter[0].weight = "1";
  const heavy = SET_A.map((entry) => ({ validator: entry.validator, weight: 2 }));
  const loweredFromHeavy = [{ validator: "a1", weight: 1 }, { validator: "a2", weight: 1 }, { validator: "a3", weight: 1 }, { validator: "a4", weight: 1 }];
  assert.throws(
    () => controller.proposeSetChange({ currentSet: heavy, nextSet: loweredFromHeavy, effectiveHeight: 2 }),
    (error) => error.code === "VALIDATOR_SET_QUORUM_DOWNGRADE",
  );
  assert.equal(quorumThreshold(6n) > quorumThreshold(4n), true);
  assert.ok(setDigest(SET_A) !== setDigest(SET_B));
  controller.proposeSetChange({ currentSet: SET_A, nextSet: SET_B, currentEpoch: 0, effectiveHeight: 2 });
  assert.throws(
    () => controller.proposeSetChange({
      currentSet: SET_A,
      nextSet: [{ validator: "a1", weight: 2 }, { validator: "a2", weight: 2 }],
      currentEpoch: 0,
      effectiveHeight: 3,
    }),
    (error) => error.code === "VALIDATOR_SET_CHANGE_PENDING",
  );
});

test("P22 validator set: same chain state gives the same effective set, and a lost change block recovers on redelivery", () => {
  const finality = new FinalityTracker();
  finality.recordCommitment({
    height: 1, hash: H("block-1"), round: 0, power: 3n, total: 4n,
    certificate: cert(["a1", "a2", "a3"]).signatures,
    validators: SET_A.map((entry) => entry.validator),
  });
  const controller = new ValidatorSetController(policyOn);
  const change = controller.proposeSetChange({
    currentSet: SET_A,
    nextSet: SET_B,
    currentEpoch: 0,
    effectiveHeight: 2,
    finality,
  });
  const blocks = [
    { height: 0, hash: H("genesis") },
    { height: 1, hash: H("block-1") },
    { height: 2, hash: H("block-2"), validatorSetChange: { nextSet: SET_B } },
  ];
  // Before the change block arrives, the effective set is still epoch 0 set A.
  const before = deriveEffectiveValidatorSet({ policy: policyOn, genesisSet: SET_A, blocks, finalizedHeight: 1, finality });
  assert.equal(before.epoch, 0);
  assert.equal(before.digest, setDigest(SET_A));

  // Change block was lost; now it is delivered and finalized.
  const first = controller.recordFinalizedChange({
    changeId: change.changeId,
    finality,
    height: 2,
    hash: H("block-2"),
    round: 0,
    certificate: cert(["a1", "a2", "a3"], 0),
  });
  assert.equal(first.applied, true);
  assert.equal(first.duplicate, false);
  assert.equal(finality.finalizedHeight, 2);
  // FinalityTracker remains the single record of the set that finalized block 2.
  assert.deepEqual([...finality.finalizedValidators].sort(), SET_A.map((entry) => entry.validator).sort());

  const after = deriveEffectiveValidatorSet({ policy: policyOn, genesisSet: SET_A, blocks, finalizedHeight: 2, finality });
  const otherNode = deriveEffectiveValidatorSet({ policy: policyOn, genesisSet: SET_A, blocks: blocks.map((b) => ({ ...b })), finalizedHeight: 2, finality: new FinalityTracker() });
  assert.equal(after.epoch, 1);
  assert.equal(after.digest, setDigest(SET_B));
  assert.equal(after.digest, otherNode.digest);
  assert.deepEqual(after.set.map((entry) => ({ validator: entry.validator, weight: Number(entry.weight) })), SET_B);
  assert.deepEqual(after.set, otherNode.set);

  // Redelivery of the same change block is idempotent and does not apply twice.
  const second = controller.recordFinalizedChange({
    changeId: change.changeId,
    finality,
    height: 2,
    hash: H("block-2"),
    round: 0,
    certificate: cert(["a1", "a2", "a3"], 0),
  });
  assert.equal(second.duplicate, true);
  assert.equal(finality.finalizedHeight, 2);
  assert.equal(deriveEffectiveValidatorSet({ policy: policyOn, genesisSet: SET_A, blocks, finalizedHeight: 2 }).epoch, 1);
});

test("P22 validator set: finality set mismatch and conflicting change commitment are refused", () => {
  const finality = new FinalityTracker();
  finality.recordCommitment({
    height: 1, hash: H("block-1"), round: 0, power: 3n, total: 4n,
    certificate: cert(["a1", "a2", "a3"]).signatures,
    validators: SET_B.map((entry) => entry.validator),
  });
  const blocks = [{ height: 0, hash: H("genesis") }, { height: 1, hash: H("block-1") }];
  assert.throws(
    () => deriveEffectiveValidatorSet({ policy: policyOn, genesisSet: SET_A, blocks, finalizedHeight: 1, finality }),
    (error) => error.code === "VALIDATOR_SET_FINALITY_MISMATCH",
  );
  const controller = new ValidatorSetController(policyOn);
  const change = controller.proposeSetChange({ currentSet: SET_A, nextSet: SET_B, currentEpoch: 0, effectiveHeight: 2, finality });
  finality.recordCommitment({
    height: 2, hash: H("other-2"), round: 0, power: 3n, total: 4n,
    certificate: cert(["a1", "a2", "a3"]).signatures,
    validators: SET_A.map((entry) => entry.validator),
  });
  assert.throws(
    () => controller.recordFinalizedChange({
      changeId: change.changeId,
      finality,
      height: 2,
      hash: H("block-2"),
      round: 0,
      certificate: cert(["a1", "a2", "a3"], 0),
    }),
    (error) => error.code === "FINALITY_CONFLICT",
  );
});
