import { test } from "node:test";
import assert from "node:assert/strict";
import { generateValidatorKey, DEFAULT_STAKE } from "../node/tools.js";
import { signText, sha256Hex } from "../chain/crypto.js";
import {
  applyBlock,
  applyUserTx,
  cloneState,
  attachStateRoot,
  buildBlock,
  createGenesisConfig,
  genesisBlock,
  genesisState,
  normalizeTx,
  stateRootOf,
  withWork,
} from "../chain/core.js";
import {
  operatorCommitmentV3,
  operatorGroupCommitmentV3,
  validatorRegistrationMessageV3,
} from "../chain/validator-registration-v3.js";

const EASY = "f".repeat(64);
const T0 = 1_700_000_000;

async function setup(stateRootVersion = 3) {
  const validators = [];
  for (let i = 0; i < 4; i++) validators.push(await generateValidatorKey());
  const config = createGenesisConfig({
    chainId: "snn-validator-registration-v3-test",
    timestamp: T0,
    allocations: [],
    validators: validators.map((key) => ({ publicKey: key.publicKey, stake: DEFAULT_STAKE })),
    maxShareBps: 4000,
    rules: "hybrid-v1",
    powTarget: EASY,
    stateRootVersion,
  });
  return { config, validators, genesis: genesisBlock(config), state: genesisState(config) };
}

async function registrationTx(config, validator, operator, identity = "operator-claim-one") {
  const tx = {
    type: "validator-register",
    chainId: config.chainId,
    validator: validator.publicKey,
    operatorPublicKey: operator.publicKey,
    identityCommitment: sha256Hex(identity),
  };
  const message = validatorRegistrationMessageV3(tx);
  return {
    ...tx,
    signatureValidator: await signText(validator.privateKeyDer, message),
    signatureOperator: await signText(operator.privateKeyDer, message),
  };
}

test("V3 operator registration requires and verifies signatures from both validator and operator keys", async () => {
  const s = await setup();
  const operator = await generateValidatorKey();
  const tx = await registrationTx(s.config, s.validators[0], operator);
  const block0 = buildBlock({
    height: 1,
    timestamp: T0 + 1,
    prevHash: s.genesis.hash,
    txs: [tx],
  });
  const rooted = await attachStateRoot(s.state, block0, s.genesis, s.config);
  const block = withWork(rooted, s.config, s.genesis);
  const next = await applyBlock(s.state, block, s.genesis, s.config);
  const record = next.validatorRegistry.get(s.validators[0].publicKey);
  assert.equal(record.operatorCommitment, operatorCommitmentV3(operator.publicKey));
  assert.equal(record.operatorGroupCommitment, operatorGroupCommitmentV3(operator.publicKey));
  assert.equal(record.identityCommitment, tx.identityCommitment);
  assert.equal(record.status, "active");
  assert.equal(record.trustScoreBps, 0); // key enrollment alone never grants reputation or committee weight.
  assert.notEqual(stateRootOf(next, s.config), stateRootOf(s.state, s.config));
  assert.equal(block.stateRoot, stateRootOf(next, s.config));
});

test("registration rejects a forged validator signature or operator signature", async () => {
  const s = await setup();
  const operator = await generateValidatorKey();
  const valid = await registrationTx(s.config, s.validators[0], operator);
  const badValidator = { ...valid, signatureValidator: "0".repeat(128) };
  await assert.rejects(
    applyUserTx(await cloneState(s.state), badValidator, s.config, 0n, 1),
    (error) => error.code === "VALIDATOR_REGISTRATION_PROOF_INVALID",
  );
  const badOperator = { ...valid, signatureOperator: "0".repeat(128) };
  await assert.rejects(
    applyUserTx(await cloneState(s.state), badOperator, s.config, 0n, 1),
    (error) => error.code === "VALIDATOR_REGISTRATION_PROOF_INVALID",
  );
});

test("operator key cannot reuse another validator consensus key", async () => {
  const s = await setup();
  const tx = await registrationTx(s.config, s.validators[0], s.validators[1]);
  await assert.rejects(
    applyUserTx(await cloneState(s.state), tx, s.config, 0n, 1),
    (error) => error.code === "VALIDATOR_OPERATOR_KEY_CONFLICTS_WITH_VALIDATOR",
  );
});

test("one operator key cannot be bound to two validators", async () => {
  const s = await setup();
  const operator = await generateValidatorKey();
  const first = await registrationTx(s.config, s.validators[0], operator, "claim-a");
  const second = await registrationTx(s.config, s.validators[1], operator, "claim-b");
  const shadow = await cloneState(s.state);
  await applyUserTx(shadow, first, s.config, 0n, 1);
  await assert.rejects(
    applyUserTx(shadow, second, s.config, 0n, 1),
    (error) => error.code === "VALIDATOR_OPERATOR_KEY_ALREADY_BOUND",
  );
});

test("one identity claim cannot be rebound to a second validator key", async () => {
  const s = await setup();
  const operatorA = await generateValidatorKey();
  const operatorB = await generateValidatorKey();
  const first = await registrationTx(s.config, s.validators[0], operatorA, "same-claimed-identity");
  const second = await registrationTx(s.config, s.validators[1], operatorB, "same-claimed-identity");
  const shadow = await cloneState(s.state);
  await applyUserTx(shadow, first, s.config, 0n, 1);
  await assert.rejects(
    applyUserTx(shadow, second, s.config, 0n, 1),
    (error) => error.code === "VALIDATOR_IDENTITY_CLAIM_ALREADY_BOUND",
  );
});

test("registration proof is chain-bound and cannot be replayed on another chain", async () => {
  const s = await setup();
  const operator = await generateValidatorKey();
  const tx = await registrationTx(s.config, s.validators[0], operator);
  await assert.rejects(
    applyUserTx(await cloneState(s.state), {
      ...tx,
      chainId: "snn-another-chain",
    }, s.config, 0n, 1),
    (error) => error.code === "VALIDATOR_REGISTRATION_CHAIN_MISMATCH",
  );
});

test("registration is rejected outside V3 and rejects caller-supplied verification flags", async () => {
  const s = await setup(2);
  const operator = await generateValidatorKey();
  const tx = await registrationTx(s.config, s.validators[0], operator);
  await assert.rejects(
    applyUserTx(await cloneState(s.state), tx, s.config, 0n, 1),
    (error) => error.code === "VALIDATOR_REGISTRATION_REQUIRES_V3",
  );
  assert.throws(
    () => normalizeTx({ ...tx, operatorIndependenceVerified: true }),
    (error) => error.code === "BAD_VALIDATOR_REGISTRATION",
  );
});

test("a validator can enroll only once; replaying the same proof is rejected", async () => {
  const s = await setup();
  const operator = await generateValidatorKey();
  const tx = await registrationTx(s.config, s.validators[0], operator);
  const shadow = await cloneState(s.state);
  await applyUserTx(shadow, tx, s.config, 0n, 1);
  await assert.rejects(
    applyUserTx(shadow, tx, s.config, 0n, 1),
    (error) => error.code === "VALIDATOR_REGISTRATION_ALREADY_ENROLLED",
  );
});
