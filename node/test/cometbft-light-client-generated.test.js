import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { verifyCometBFTLightBlockUpdate } from "../cometbft-light-client.js";
import { verifyWitnessCommitProof } from "../signer-witness-record-proof.js";

const fixture = JSON.parse(
  await readFile(new URL("./fixtures/generated-lightblock.json", import.meta.url), "utf8"),
);

test("independently verifies real four-node CometBFT v0.40.1 LightBlocks from the Go network test", () => {
  const verdict = verifyCometBFTLightBlockUpdate(fixture);
  assert.equal(verdict.ok, true, JSON.stringify(verdict.error));
});

test("rejects a tampered signature in the Go-generated LightBlock pair", () => {
  const untrusted = structuredClone(fixture.untrusted);
  const signature = untrusted.signed_header.commit.signatures.find(
    (item) => item.block_id_flag === 2 && typeof item.signature === "string",
  );
  assert.ok(signature, "fixture must contain a commit signature");
  signature.signature = Buffer.alloc(64).toString("base64");

  const verdict = verifyCometBFTLightBlockUpdate({ ...fixture, untrusted });
  assert.equal(verdict.ok, false);
});

test("verifies the committed schema-v3 Witness record proof against the matching real CometBFT LightBlock", () => {
  assert.equal(fixture.record_proof.record.schema_version, 3);
  assert.equal(fixture.record_proof.chain_id, fixture.record_expected.chainId);
  const result = verifyWitnessCommitProof({
    recordProof: fixture.record_proof,
    trustedLightBlock: fixture.trusted,
    untrustedLightBlock: fixture.untrusted,
    options: fixture.options,
    now: fixture.now,
    expected: fixture.record_expected,
  });
  assert.equal(result.ok, true);
  assert.equal(result.stateHeight, fixture.record_proof.height);
  assert.equal(result.headerHeight, String(Number(fixture.record_proof.height) + 1));
  assert.equal(result.appHash, Buffer.from(fixture.record_proof.app_hash, "base64").toString("hex"));
});

test("rejects a committed v3 record proof with a changed reconciliation digest", () => {
  const expected = {
    ...fixture.record_expected,
    reconciliationDigest: "00".repeat(32),
  };
  assert.throws(() => verifyWitnessCommitProof({
    recordProof: fixture.record_proof,
    trustedLightBlock: fixture.trusted,
    untrustedLightBlock: fixture.untrusted,
    options: fixture.options,
    now: fixture.now,
    expected,
  }));
});

test("rejects a committed v3 record proof whose AppHash differs from the authenticated header", () => {
  const recordProof = structuredClone(fixture.record_proof);
  recordProof.app_hash = Buffer.alloc(32, 0x5a).toString("base64");
  assert.throws(() => verifyWitnessCommitProof({
    recordProof,
    trustedLightBlock: fixture.trusted,
    untrustedLightBlock: fixture.untrusted,
    options: fixture.options,
    now: fixture.now,
    expected: fixture.record_expected,
  }));
});

test("rejects a tampered CometBFT commit when it is used to authenticate the v3 record proof", () => {
  const untrusted = structuredClone(fixture.untrusted);
  const signature = untrusted.signed_header.commit.signatures.find(
    (item) => item.block_id_flag === 2 && typeof item.signature === "string",
  );
  assert.ok(signature, "fixture must contain a commit signature");
  signature.signature = Buffer.alloc(64, 0xa5).toString("base64");
  assert.throws(() => verifyWitnessCommitProof({
    recordProof: fixture.record_proof,
    trustedLightBlock: fixture.trusted,
    untrustedLightBlock: untrusted,
    options: fixture.options,
    now: fixture.now,
    expected: fixture.record_expected,
  }));
});

test("rejects a v3 record proof paired with a different CometBFT chain", () => {
  const untrusted = structuredClone(fixture.untrusted);
  untrusted.signed_header.header.chain_id = "snn-witness-wrong-chain";
  assert.throws(() => verifyWitnessCommitProof({
    recordProof: fixture.record_proof,
    trustedLightBlock: fixture.trusted,
    untrustedLightBlock: untrusted,
    options: fixture.options,
    now: fixture.now,
    expected: fixture.record_expected,
  }));
});
