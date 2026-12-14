import { test } from "node:test";
import assert from "node:assert/strict";
import { Ledger } from "../js/ledger.js";
import { EvmAccounts } from "../evm/state.js";
import { generateValidatorKey, DEFAULT_STAKE } from "../node/tools.js";
import { signText } from "../chain/crypto.js";
import {
  appendValidatorEvidenceRootV3,
  compositeStateRootV3,
  createValidatorRegistryV3,
  validatorRegistryRootV3,
  ZERO_COMMITMENT_V3,
} from "../chain/stateroot-v3.js";
import {
  applyBlock,
  attachStateRoot,
  buildBlock,
  createGenesisConfig,
  genesisBlock,
  genesisState,
  stateRootOf,
  voteMessage,
  withWork,
} from "../chain/core.js";

const V1 = "1".repeat(64);
const V2 = "2".repeat(64);
const EVM = "0x" + "c".repeat(64);

function registryFor(stakes) {
  return createValidatorRegistryV3(stakes);
}

test("V3 validator registry root is canonical and order-independent", () => {
  const firstStakes = new Map([[V1, 100n], [V2, 200n]]);
  const secondStakes = new Map([[V2, 200n], [V1, 100n]]);
  assert.equal(
    validatorRegistryRootV3(firstStakes, new Set(), registryFor(firstStakes)),
    validatorRegistryRootV3(secondStakes, new Set(), registryFor(secondStakes)),
  );
});

test("V3 registry root commits to operator, identity, trust, lock, slash, reward, policy, evidence and appeal fields", () => {
  const stakes = new Map([[V1, 100n]]);
  const base = registryFor(stakes);
  const root = validatorRegistryRootV3(stakes, new Set(), base);
  const changes = [
    ["operatorCommitment", "a".repeat(64)],
    ["identityCommitment", "b".repeat(64)],
    ["operatorGroupCommitment", "c".repeat(64)],
    ["status", "suspended"],
    ["trustScoreBps", 1],
    ["lockedStake", 1n],
    ["slashedTotal", 1n],
    ["rewardNonce", 1],
    ["policyVersion", 2],
    ["evidenceRoot", "d".repeat(64)],
    ["appealRoot", "e".repeat(64)],
  ];
  for (const [field, value] of changes) {
    const changed = registryFor(stakes);
    changed.get(V1)[field] = value;
    assert.notEqual(validatorRegistryRootV3(stakes, new Set(), changed), root, field);
  }
});

test("V3 registry rejects incomplete sets, malformed commitments, invalid counters and jail mismatches", () => {
  const stakes = new Map([[V1, 100n]]);
  const registry = registryFor(stakes);
  assert.throws(() => validatorRegistryRootV3(stakes, new Set(), new Map()), { code: "BAD_V3_VALIDATOR_REGISTRY" });
  const malformed = registryFor(stakes);
  malformed.get(V1).identityCommitment = "ABC";
  assert.throws(() => validatorRegistryRootV3(stakes, new Set(), malformed), { code: "BAD_V3_VALIDATOR_REGISTRY" });
  const overLocked = registryFor(stakes);
  overLocked.get(V1).lockedStake = 101n;
  assert.throws(() => validatorRegistryRootV3(stakes, new Set(), overLocked), { code: "BAD_V3_VALIDATOR_REGISTRY" });
  assert.throws(() => validatorRegistryRootV3(stakes, new Set([V1]), registry), { code: "BAD_V3_VALIDATOR_REGISTRY" });
});

test("V3 composite root commits to the V3 registry and rejects invalid EVM roots", () => {
  const ledger = new Ledger("snn-v3-root-test");
  const stakes = new Map([[V1, 100n]]);
  const registry = registryFor(stakes);
  const base = compositeStateRootV3(ledger, stakes, new Set(), registry, EVM);
  registry.get(V1).rewardNonce += 1;
  assert.notEqual(compositeStateRootV3(ledger, stakes, new Set(), registry, EVM), base);
  assert.throws(() => compositeStateRootV3(ledger, stakes, new Set(), registry, "0xABC"), { code: "BAD_V3_EVM_ROOT" });
});

test("validator evidence accumulator is domain-separated and append-only", () => {
  const first = appendValidatorEvidenceRootV3(ZERO_COMMITMENT_V3, { height: 1, evidence: "first" });
  const second = appendValidatorEvidenceRootV3(first, { height: 2, evidence: "second" });
  assert.notEqual(first, ZERO_COMMITMENT_V3);
  assert.notEqual(second, first);
  assert.notEqual(
    appendValidatorEvidenceRootV3(ZERO_COMMITMENT_V3, { height: 2, evidence: "second" }),
    second,
  );
});

test("V3 genesis and block execution commit double-sign slashing into validator registry state", async () => {
  const keys = [];
  for (let i = 0; i < 4; i++) keys.push(await generateValidatorKey());
  const config = createGenesisConfig({
    chainId: "snn-v3-slashing-test",
    timestamp: 1_700_000_000,
    allocations: [],
    validators: keys.map((key) => ({ publicKey: key.publicKey, stake: DEFAULT_STAKE })),
    maxShareBps: 4000,
    rules: "hybrid-v1",
    powTarget: "f".repeat(64),
    stateRootVersion: 3,
  });
  const genesis = genesisBlock(config);
  const state0 = genesisState(config);
  assert.equal(state0.validatorRegistry.size, 4);
  assert.equal(stateRootOf(state0, config).length, 64);

  const culprit = keys[3];
  const blockA = "a".repeat(64);
  const blockB = "b".repeat(64);
  const evidence = {
    type: "precommit",
    validator: culprit.publicKey,
    height: 0,
    round: 0,
    blockA,
    signatureA: await signText(culprit.privateKeyDer, voteMessage(config.chainId, "precommit", 0, 0, blockA)),
    blockB,
    signatureB: await signText(culprit.privateKeyDer, voteMessage(config.chainId, "precommit", 0, 0, blockB)),
  };
  const parent = genesis;
  const raw = buildBlock({
    height: 1,
    timestamp: parent.timestamp + 10,
    prevHash: parent.hash,
    txs: [],
    evidence: [evidence],
  });
  const rooted = await attachStateRoot(state0, raw, parent, config);
  const worked = withWork(rooted, config, parent);
  const next = await applyBlock(state0, worked, parent, config);

  const record = next.validatorRegistry.get(culprit.publicKey);
  assert.equal(record.status, "jailed");
  assert.equal(record.slashedTotal, DEFAULT_STAKE * 5n / 100n);
  assert.notEqual(record.evidenceRoot, ZERO_COMMITMENT_V3);
  assert.equal(next.stakes.get(culprit.publicKey), DEFAULT_STAKE - DEFAULT_STAKE * 5n / 100n);
  assert.equal(worked.stateRoot, stateRootOf(next, config));
  assert.equal(stateRootOf(state0, config), stateRootOf(genesisState(config), config));
});
