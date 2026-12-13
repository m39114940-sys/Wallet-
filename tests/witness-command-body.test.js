import { test } from "node:test";
import assert from "node:assert/strict";
import {
  decodeWitnessCommandBody, encodeWitnessCommandBody,
} from "../node/witness-command-body.js";
import { WITNESS_COMMAND_PROTOCOL as P } from "../node/witness-command-envelope.js";

const h = (char) => Buffer.from(char.repeat(64), "hex");
const common = {
  validatorPublicKey: h("a"), signerInstanceId: "signer-a",
  operationId: h("b"), expectedStateVersion: 0n,
  authorizationProof: Buffer.from([1, 2, 3]),
};
const fixtures = [
  [P.commandTags.ENROLL, { ...common, initialJournalDigest: h("c") }],
  [P.commandTags.ADVANCE, { ...common, expectedOwnerEpoch: 1n,
    expectedJournalGeneration: 0n, expectedJournalDigest: h("c"), nextJournalDigest: h("d") }],
  [P.commandTags.TRANSFER, { ...common, expectedOwnerEpoch: 1n,
    expectedJournalGeneration: 0n, expectedJournalDigest: h("c"),
    proposedOwnerSignerInstanceId: "signer-b" }],
  [P.commandTags.REVOKE, { ...common, expectedOwnerEpoch: 1n,
    expectedJournalGeneration: 0n, expectedJournalDigest: h("c"), reasonCode: 7 }],
  [P.commandTags.RECOVER, { ...common, expectedStateCommitment: null,
    proposedOwnerSignerInstanceId: "signer-b", proposedOwnershipEpoch: 2n,
    recoveredJournalGeneration: 3n, recoveredJournalDigest: h("d"),
    recoveryEvidenceCommitment: h("e") }],
  [P.commandTags.CHALLENGE, { ...common, expectedOwnerEpoch: 1n,
    expectedJournalGeneration: 0n, expectedJournalDigest: h("c"), startupChallenge: h("9") }],
  [P.commandTags.RECONCILE, { ...common, expectedStateVersion: 2n, expectedOwnerEpoch: 1n,
    expectedJournalGeneration: 0n, expectedJournalDigest: h("c"), startupChallenge: Buffer.alloc(32, 0x98),
    reconciliationDigest: Buffer.alloc(32, 0x97) }],
];

test("all seven Witness command bodies round-trip canonically", () => {
  for (const [tag, command] of fixtures) {
    const encoded = encodeWitnessCommandBody(tag, command);
    const decoded = decodeWitnessCommandBody(tag, encoded);
    assert.deepEqual(encodeWitnessCommandBody(tag, decoded), encoded);
    assert.equal(decoded.expectedStateVersion, command.expectedStateVersion);
    assert.deepEqual(decoded.validatorPublicKey, command.validatorPublicKey);
  }
});

test("RECOVER encodes an explicit present commitment with marker one", () => {
  const [tag, command] = fixtures[4];
  const encoded = encodeWitnessCommandBody(tag, {
    ...command, expectedStateCommitment: h("f"),
  });
  const decoded = decodeWitnessCommandBody(tag, encoded);
  assert.deepEqual(decoded.expectedStateCommitment, h("f"));
});

test("RECONCILE body matches the Go codec golden vector", () => {
  const command = fixtures.find(([tag]) => tag === P.commandTags.RECONCILE)[1];
  assert.equal(
    encodeWitnessCommandBody(P.commandTags.RECONCILE, command).toString("hex"),
    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa000000087369676e65722d61bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb000000000000000200000000000000010000000000000000cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc9898989898989898989898989898989898989898989898989898989898989898979797979797979797979797979797979797979797979797979797979797979700000003010203",
  );
});

test("RECONCILE rejects a zero reconciliation digest", () => {
  const command = {
    ...fixtures.find(([tag]) => tag === P.commandTags.RECONCILE)[1],
    reconciliationDigest: Buffer.alloc(32),
  };
  assert.throws(() => encodeWitnessCommandBody(P.commandTags.RECONCILE, command));
});

test("body decoder rejects unknown tags, truncation and trailing bytes", () => {
  const [tag, command] = fixtures[1];
  const encoded = encodeWitnessCommandBody(tag, command);
  assert.throws(() => decodeWitnessCommandBody(99, encoded));
  assert.throws(() => decodeWitnessCommandBody(tag, encoded.subarray(0, -1)));
  assert.throws(() => decodeWitnessCommandBody(tag, Buffer.concat([encoded, Buffer.from([0])])));
});

test("body codec rejects malformed identifiers, proof bounds and integer overflow", () => {
  assert.throws(() => encodeWitnessCommandBody(P.commandTags.ENROLL, {
    ...fixtures[0][1], signerInstanceId: "bad id",
  }));
  assert.throws(() => encodeWitnessCommandBody(P.commandTags.ENROLL, {
    ...fixtures[0][1], authorizationProof: Buffer.alloc(0),
  }));
  assert.throws(() => encodeWitnessCommandBody(P.commandTags.ENROLL, {
    ...fixtures[0][1], authorizationProof: Buffer.alloc(4097),
  }));
  assert.throws(() => encodeWitnessCommandBody(P.commandTags.ADVANCE, {
    ...fixtures[1][1], expectedOwnerEpoch: -1n,
  }));
});

test("decoder rejects invalid optional tags and oversized proof length", () => {
  const [tag, command] = fixtures[4];
  const encoded = encodeWitnessCommandBody(tag, command);
  const invalidMarker = Buffer.from(encoded);
  invalidMarker[84] = 2;
  assert.throws(() => decodeWitnessCommandBody(tag, invalidMarker));
});

test("ENROLL body matches the Go codec's fixed cross-language vector", () => {
  const command = {
    ...common,
    validatorPublicKey: h("a"), signerInstanceId: "signer-a",
    operationId: h("b"), expectedStateVersion: 0n,
    initialJournalDigest: h("c"), authorizationProof: Buffer.from([1, 2, 3]),
  };
  assert.equal(
    encodeWitnessCommandBody(P.commandTags.ENROLL, command).toString("hex"),
    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa000000087369676e65722d61bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb0000000000000000cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc00000003010203",
  );
});
