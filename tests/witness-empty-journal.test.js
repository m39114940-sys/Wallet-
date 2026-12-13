import { test } from "node:test";
import assert from "node:assert/strict";
import {
  canonicalEmptyValidatorSignerJournalBytes,
  canonicalEmptyValidatorSignerJournalDigest,
} from "../node/witness-empty-journal.js";

const identity = { chainId: "snn-witness-test", validatorPublicKey: "a".repeat(64) };

test("empty signer journal bytes exactly match the V1 journal's initial JSON state", () => {
  assert.equal(
    canonicalEmptyValidatorSignerJournalBytes(identity).toString("utf8"),
    '{"version":1,"chainId":"snn-witness-test","publicKey":"' + "a".repeat(64) + '","records":{}}',
  );
});

test("empty signer journal digest matches the fixed SHA-256 vector", () => {
  assert.equal(
    canonicalEmptyValidatorSignerJournalDigest(identity).toString("hex"),
    "7260ae0006273f674e4f8d1fcc6b6b3b0a73a2fdad6a8830b567fe2cbbbfadd0",
  );
});

test("empty journal helper rejects invalid identity fields", () => {
  assert.throws(() => canonicalEmptyValidatorSignerJournalBytes({
    chainId: "bad chain", validatorPublicKey: "a".repeat(64),
  }));
  assert.throws(() => canonicalEmptyValidatorSignerJournalDigest({
    chainId: identity.chainId, validatorPublicKey: "A".repeat(64),
  }));
});
