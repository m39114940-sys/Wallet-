import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, verify } from "node:crypto";
import { fileURLToPath } from "node:url";

const generator = fileURLToPath(new URL("../scripts/generate-witness-v2-golden-vectors.mjs", import.meta.url));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function canonical(value) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    assert.ok(Number.isSafeInteger(value) && !Object.is(value, -0));
    return String(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  assert.equal(Object.getPrototypeOf(value), Object.prototype);
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
}

function publicKeyFor(label) {
  const seed = createHash("sha256").update(`SNN-WITNESS-V2-TEST-ONLY:${label}`).digest();
  const privateKey = createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]),
    format: "der",
    type: "pkcs8",
  });
  return createPublicKey(privateKey);
}

function verifyVector(domain, payload, signature, label) {
  const raw = Buffer.from(canonical(payload), "utf8");
  assert.equal(verify(null, Buffer.concat([Buffer.from(domain), raw]), publicKeyFor(label), Buffer.from(signature, "hex")), true);
}

test("Witness v2 vector generator is deterministic", () => {
  const first = execFileSync(process.execPath, [generator], { encoding: "utf8" });
  const second = execFileSync(process.execPath, [generator], { encoding: "utf8" });
  assert.equal(first, second);
});

test("Witness v2 ownership and provider vectors have canonical bytes and valid digests", () => {
  const vectors = JSON.parse(execFileSync(process.execPath, [generator], { encoding: "utf8" }));
  assert.equal(vectors.format, "snn-witness-v2-golden-vectors-draft-1");
  for (const [vector, digestField] of [
    [vectors.ownershipRecord, "recordDigest"],
    [vectors.keyProviderAttestation, "attestationDigest"],
  ]) {
    const raw = Buffer.from(canonical(vector.payload), "utf8");
    assert.equal(raw.toString("hex"), vector.canonicalPayloadHex);
    const unsigned = Object.fromEntries(Object.entries(vector.payload).filter(([key]) => key !== digestField));
    assert.equal(sha256(Buffer.from(canonical(unsigned))), vector.digest);
    assert.equal(vector.payload[digestField], vector.digest);
  }
  assert.equal(vectors.ownershipRecord.signatures.length, 3);
  assert.equal(vectors.ownershipRecord.threshold, 3);
  assert.equal(vectors.keyProviderAttestation.signatures.length, 1);
});

test("Witness v2 deterministic ownership and provider signatures verify", () => {
  const vectors = JSON.parse(execFileSync(process.execPath, [generator], { encoding: "utf8" }));
  for (const signature of vectors.ownershipRecord.signatures) {
    verifyVector(vectors.ownershipRecord.domain, vectors.ownershipRecord.payload, signature.signature, signature.keyId);
  }
  verifyVector(
    vectors.keyProviderAttestation.domain,
    vectors.keyProviderAttestation.payload,
    vectors.keyProviderAttestation.signatures[0].signature,
    "provider-1",
  );
});

test("Witness v2 emits four independently signed authority states with a 3-of-4 quorum", () => {
  const vectors = JSON.parse(execFileSync(process.execPath, [generator], { encoding: "utf8" }));
  assert.equal(vectors.authorityStateStatements.length, 4);
  assert.deepEqual(vectors.validQuorumAuthorityIds, ["authority-1", "authority-2", "authority-3"]);
  const ids = new Set();
  const keyIds = new Set();
  for (const statement of vectors.authorityStateStatements) {
    const { authorityId, authorityKeyId } = statement.payload;
    assert.equal(ids.has(authorityId), false);
    assert.equal(keyIds.has(authorityKeyId), false);
    ids.add(authorityId);
    keyIds.add(authorityKeyId);
    assert.equal(statement.canonicalPayloadHex, Buffer.from(canonical(statement.payload)).toString("hex"));
    verifyVector("SNN-WITNESS-AUTHORITY-STATE-v2\n", statement.payload, statement.signature, authorityId);
    assert.equal(authorityKeyId, `authority-key-${authorityId.slice("authority-".length)}`);
  }
});

test("generates three correctly signed statements carrying a stale owner epoch", () => {
  const vectors = JSON.parse(execFileSync(process.execPath, [generator], { encoding: "utf8" }));
  const negative = vectors.negativeQuorums.staleOwnerEpoch;
  assert.equal(negative.statements.length, 3);
  for (const statement of negative.statements) {
    const authorityId = statement.payload.authorityId;
    verifyVector("SNN-WITNESS-AUTHORITY-STATE-v2\n", statement.payload, statement.signature, authorityId);
    assert.equal(statement.payload.ownerEpoch, negative.expectedOwnerEpoch - 1);
  }
});

test("generates three correctly signed statements carrying a stale fence epoch", () => {
  const vectors = JSON.parse(execFileSync(process.execPath, [generator], { encoding: "utf8" }));
  const negative = vectors.negativeQuorums.staleFenceEpoch;
  assert.equal(negative.statements.length, 3);
  for (const statement of negative.statements) {
    const authorityId = statement.payload.authorityId;
    verifyVector("SNN-WITNESS-AUTHORITY-STATE-v2\n", statement.payload, statement.signature, authorityId);
    assert.equal(statement.payload.fenceEpoch, negative.expectedFenceEpoch - 1);
    assert.equal(statement.payload.expectedFenceEpoch, negative.expectedFenceEpoch - 1);
  }
});

test("generates correctly signed provider attestations that must fail trusted-context checks", () => {
  const vectors = JSON.parse(execFileSync(process.execPath, [generator], { encoding: "utf8" }));
  const negatives = vectors.negativeProviderAttestations;
  for (const item of Object.values(negatives)) {
    const { payload, signature } = item.statement;
    verifyVector("SNN-WITNESS-KEY-FENCE-ATTESTATION-v2\n", payload, signature, "provider-1");
  }
  assert.equal(
    negatives.staleProviderSequence.statement.payload.providerSequence,
    negatives.staleProviderSequence.expectedProviderSequence - 1,
  );
  assert.equal(negatives.fenceNotEnforced.statement.payload.fenceEnforced, false);
  assert.equal(negatives.idempotencyNotEnforced.statement.payload.idempotencyEnforced, false);
  for (const item of Object.values(negatives)) {
    const { payload } = item.statement;
    const unsigned = Object.fromEntries(Object.entries(payload).filter(([key]) => key !== "attestationDigest"));
    assert.notEqual(sha256(Buffer.from(canonical(unsigned))), payload.attestationDigest);
  }
  assert.notEqual(
    negatives.challengeMismatch.statement.payload.challenge,
    negatives.challengeMismatch.expectedChallenge,
  );
});

test("generates authority replay, duplicate-identity, and equivocation negative vectors", () => {
  const vectors = JSON.parse(execFileSync(process.execPath, [generator], { encoding: "utf8" }));
  const negatives = vectors.negativeAuthorityCases;

  const replay = negatives.replayedSequence.statement;
  verifyVector("SNN-WITNESS-AUTHORITY-STATE-v2\n", replay.payload, replay.signature, replay.payload.authorityId);
  assert.ok(replay.payload.statementSequence < negatives.replayedSequence.expectedMinimumSequence);

  const duplicate = negatives.duplicateAuthorityQuorum;
  assert.equal(duplicate.length, 3);
  const duplicateIds = duplicate.map(({ payload }) => payload.authorityId);
  assert.notEqual(new Set(duplicateIds).size, duplicateIds.length);
  for (const statement of duplicate) {
    verifyVector("SNN-WITNESS-AUTHORITY-STATE-v2\n", statement.payload, statement.signature, statement.payload.authorityId);
  }

  const equivocation = negatives.divergentFourthAuthority;
  verifyVector(
    "SNN-WITNESS-AUTHORITY-STATE-v2\n",
    equivocation.statement.payload,
    equivocation.statement.signature,
    equivocation.statement.payload.authorityId,
  );
  assert.notEqual(equivocation.statement.payload.journalDigest, equivocation.expectedJournalDigest);
  assert.equal(
    equivocation.statement.canonicalPayloadHex,
    Buffer.from(canonical(equivocation.statement.payload), "utf8").toString("hex"),
  );
});

test("publishes stable rejection expectations for every negative vector family", () => {
  const vectors = JSON.parse(execFileSync(process.execPath, [generator], { encoding: "utf8" }));
  const ids = vectors.negativeVectorExpectations.map(({ id }) => id);
  assert.deepEqual(ids, [
    "stale-owner-epoch",
    "stale-fence-epoch",
    "provider-sequence-rollback",
    "provider-fence-disabled",
    "provider-idempotency-disabled",
    "provider-challenge-mismatch",
    "authority-sequence-replay",
    "duplicate-authority",
    "authority-equivocation",
  ]);
  for (const expectation of vectors.negativeVectorExpectations) {
    assert.equal(expectation.expected, "reject");
    assert.match(expectation.errorCode, /^WITNESS_V2_[A-Z_]+$/);
  }
});

test("includes a complete valid four-of-four authority statement set", () => {
  const vectors = JSON.parse(execFileSync(process.execPath, [generator], { encoding: "utf8" }));
  assert.deepEqual(vectors.validFourOfFourQuorumAuthorityIds, [
    "authority-1", "authority-2", "authority-3", "authority-4",
  ]);
  assert.equal(vectors.authorityStateStatements.length, 4);
  for (const statement of vectors.authorityStateStatements) {
    verifyVector(
      "SNN-WITNESS-AUTHORITY-STATE-v2\n",
      statement.payload,
      statement.signature,
      statement.payload.authorityId,
    );
  }
});
