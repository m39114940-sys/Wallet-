import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  assertWitnessProofMatchesHeader,
  verifyWitnessRecordProof,
} from "../node/signer-witness-record-proof.js";

const proof = JSON.parse(readFileSync(new URL("../witness/testdata/record-proof-v1.json", import.meta.url), "utf8"));
const expected = {
  chainId: "snn-proof-vector",
  validatorPublicKey: "11".repeat(32),
  signerInstanceId: "signer-vector",
  ownershipEpoch: "1",
  journalGeneration: "7",
  journalDigest: "22".repeat(32),
  startupChallenge: "55".repeat(32),
};

test("Node.js verifier matches the Go Witness record proof golden vector", () => {
  const result = verifyWitnessRecordProof(proof, expected);
  assert.equal(result.ok, true);
  assert.equal(result.appHash, "e1c7269535cbfd66f11ff84c69c3e43860528ff8c0db5dd22492b2259f39fc77");
  assert.equal(result.stateHeight, "9");
  assert.equal(result.ownershipEpoch, "1");
  assert.equal(result.journalGeneration, "7");
});

test("Node.js verifier validates the Witness v3 reconciliation proof vector", () => {
  const v3 = JSON.parse(readFileSync(new URL("../witness/testdata/record-proof-v3.json", import.meta.url), "utf8"));
  const v3Expected = {
    ...expected,
    reconciliationDigest: "66".repeat(32),
  };
  const result = verifyWitnessRecordProof(v3, v3Expected);
  assert.equal(result.ok, true);
  assert.equal(result.appHash, "75c3c82dd53f32145f3a92f5b4f1feb3228774d9a5df9848ee7e71a0441834d1");
  assert.throws(() => verifyWitnessRecordProof(v3, {
    ...v3Expected, reconciliationDigest: "67".repeat(32),
  }));
  assert.throws(() => verifyWitnessRecordProof(v3, expected));
  assert.throws(() => verifyWitnessRecordProof(v3, {
    ...v3Expected, reconciliationDigest: "00".repeat(32),
  }));
});

test("Node.js verifier validates a multi-level three-leaf Merkle proof", () => {
  const multi = JSON.parse(readFileSync(new URL("../witness/testdata/record-proof-v1-three-leaf.json", import.meta.url), "utf8"));
  const result = verifyWitnessRecordProof(multi, expected);
  assert.equal(result.ok, true);
  assert.equal(result.appHash, "6b78598810035eb7d3efee12e6047337681e8cdf79d0a0321e2ee53faa2c0d0a");
  assert.equal(result.stateHeight, "9");

  const wrongDirection = structuredClone(multi);
  wrongDirection.siblings[1].sibling_on_left = true;
  assert.throws(() => verifyWitnessRecordProof(wrongDirection, expected));

  const missingSibling = structuredClone(multi);
  missingSibling.siblings.pop();
  assert.throws(() => verifyWitnessRecordProof(missingSibling, expected));
});

test("Node.js verifier rejects changed identity, owner, epoch, generation, digest, or challenge", () => {
  const variants = [
    { ...expected, chainId: "wrong-chain" },
    { ...expected, validatorPublicKey: "33".repeat(32) },
    { ...expected, signerInstanceId: "old-signer" },
    { ...expected, ownershipEpoch: "2" },
    { ...expected, journalGeneration: "8" },
    { ...expected, journalDigest: "44".repeat(32) },
    { ...expected, startupChallenge: "66".repeat(32) },
  ];
  for (const variant of variants) {
    assert.throws(() => verifyWitnessRecordProof(proof, variant));
  }
});

test("Node.js verifier rejects an all-zero startup challenge", () => {
  assert.throws(() => verifyWitnessRecordProof(proof, {
    ...expected,
    startupChallenge: "00".repeat(32),
  }));
});

test("Node.js verifier rejects malformed base64, tree paths, and root tampering", () => {
  const badBase64 = structuredClone(proof);
  badBase64.record.startup_challenge = "not-base64!";
  assert.throws(() => verifyWitnessRecordProof(badBase64, expected));

  const extraSibling = structuredClone(proof);
  extraSibling.siblings = [{ sibling: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=", sibling_on_left: false }];
  assert.throws(() => verifyWitnessRecordProof(extraSibling, expected));

  const badOperationsRoot = structuredClone(proof);
  badOperationsRoot.operations_root = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
  assert.throws(() => verifyWitnessRecordProof(badOperationsRoot, expected));

  const badRecordsRoot = structuredClone(proof);
  badRecordsRoot.records_root = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
  assert.throws(() => verifyWitnessRecordProof(badRecordsRoot, expected));
});

test("Node.js verifier binds state proof to the previous-height CometBFT AppHash", () => {
  const header = {
    chain_id: "snn-proof-vector",
    height: "10",
    app_hash: Buffer.from(proof.app_hash, "base64").toString("hex").toUpperCase(),
  };
  const result = assertWitnessProofMatchesHeader(proof, header, expected.chainId);
  assert.deepEqual(result, { headerHeight: "10", stateHeight: "9" });

  assert.throws(() => assertWitnessProofMatchesHeader(proof, { ...header, height: "11" }, expected.chainId));
  assert.throws(() => assertWitnessProofMatchesHeader(proof, { ...header, chain_id: "wrong-chain" }, expected.chainId));
  assert.throws(() => assertWitnessProofMatchesHeader(proof, { ...header, app_hash: "00".repeat(32) }, expected.chainId));
  // Only the canonical CometBFT JSON encoding (upper-case hex) is accepted for the header.
  assert.throws(() => assertWitnessProofMatchesHeader(proof, { ...header, app_hash: header.app_hash.toLowerCase() }, expected.chainId));
  assert.throws(() => assertWitnessProofMatchesHeader(proof, { ...header, app_hash: proof.app_hash }, expected.chainId));
});
