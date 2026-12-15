#!/usr/bin/env node
// Deterministic, TEST-ONLY Witness v2 vector generator.
// Uses fixed seeds derived from labels; never use generated keys in production.
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

function canonical(value) {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || Object.is(value, -0)) {
      throw new Error("WITNESS_V2_VECTOR_UNSAFE_INTEGER");
    }
    return String(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && Object.getPrototypeOf(value) === Object.prototype) {
    return `{${Object.keys(value).sort().map((key) =>
      `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  throw new Error("WITNESS_V2_VECTOR_UNSUPPORTED_VALUE");
}

const canonicalBytes = (value) => Buffer.from(canonical(value), "utf8");

function testKey(label) {
  const seed = createHash("sha256")
    .update(`SNN-WITNESS-V2-TEST-ONLY:${label}`)
    .digest();
  const privateKey = createPrivateKey({
    key: Buffer.concat([
      Buffer.from("302e020100300506032b657004220420", "hex"),
      seed,
    ]),
    format: "der",
    type: "pkcs8",
  });
  const publicKey = createPublicKey(privateKey)
    .export({ format: "der", type: "spki" })
    .subarray(-32)
    .toString("hex");
  return { privateKey, publicKey };
}

function digestWithout(payload, digestField) {
  const unsigned = Object.fromEntries(
    Object.entries(payload).filter(([key]) => key !== digestField),
  );
  return sha256(canonicalBytes(unsigned));
}

function signPayload(domain, payload, key) {
  return sign(
    null,
    Buffer.concat([Buffer.from(domain, "utf8"), canonicalBytes(payload)]),
    key.privateKey,
  ).toString("hex");
}

const controlKeys = [1, 2, 3].map((n) => ({
  keyId: `control-${n}`,
  ...testKey(`control-${n}`),
}));
const providerKey = { keyId: "provider-1", ...testKey("provider-1") };
const authorityKeys = [1, 2, 3, 4].map((n) => ({
  authorityId: `authority-${n}`,
  keyId: `authority-key-${n}`,
  ...testKey(`authority-${n}`),
}));

const ownership = {
  protocol: "SNN-WITNESS-OWNERSHIP-RECORD-v2",
  chainId: "snn-testnet",
  validatorPublicKey: "11".repeat(32),
  signerInstanceId: "signer-test-01",
  ownerId: "operator-a",
  ownerEpoch: 2,
  fenceEpoch: 7,
  transferId: "genesis-enrollment-test",
  authoritySetVersion: 1,
  keyProviderId: "provider-test-1",
  controlSequence: 1,
  previousRecordDigest: null,
  recordDigest: "",
  controlKeySetVersion: 1,
};
ownership.recordDigest = digestWithout(ownership, "recordDigest");
const ownershipDomain = "SNN-WITNESS-OWNERSHIP-RECORD-v2\n";
const ownershipSignatures = controlKeys.map((key) => ({
  keyId: key.keyId,
  signature: signPayload(ownershipDomain, ownership, key),
}));

const challenge = "22".repeat(32);
const operationId = "33".repeat(32);
const requestDigest = "44".repeat(32);
const attestation = {
  protocol: "SNN-WITNESS-KEY-FENCE-ATTESTATION-v2",
  keyProviderId: "provider-test-1",
  keyId: providerKey.keyId,
  keyProviderKeySetVersion: 1,
  challenge,
  chainId: ownership.chainId,
  validatorPublicKey: ownership.validatorPublicKey,
  signerInstanceId: ownership.signerInstanceId,
  ownerId: ownership.ownerId,
  activeOwnerEpoch: ownership.ownerEpoch,
  activeFenceEpoch: ownership.fenceEpoch,
  operationId,
  requestDigest,
  providerSequence: 1,
  fenceEnforced: true,
  idempotencyEnforced: true,
  attestationDigest: "",
};
attestation.attestationDigest = digestWithout(attestation, "attestationDigest");
const attestationDomain = "SNN-WITNESS-KEY-FENCE-ATTESTATION-v2\n";
const attestationSignature = signPayload(attestationDomain, attestation, providerKey);

function makeProviderNegative(field, value) {
  const payload = { ...attestation, [field]: value };
  payload.attestationDigest = digestWithout(payload, "attestationDigest");
  return {
    payload,
    canonicalPayloadHex: canonicalBytes(payload).toString("hex"),
    signature: signPayload(attestationDomain, payload, providerKey),
  };
}

const negativeProviderAttestations = {
  staleProviderSequence: {
    expectedProviderSequence: attestation.providerSequence + 1,
    statement: makeProviderNegative("providerSequence", attestation.providerSequence),
  },
  fenceNotEnforced: {
    statement: makeProviderNegative("fenceEnforced", false),
  },
  idempotencyNotEnforced: {
    statement: makeProviderNegative("idempotencyEnforced", false),
  },
  challengeMismatch: {
    expectedChallenge: challenge,
    statement: makeProviderNegative("challenge", "66".repeat(32)),
  },
};

const stateDomain = "SNN-WITNESS-AUTHORITY-STATE-v2\n";
const statements = authorityKeys.map((authority) => {
  const payload = {
    protocol: "SNN-WITNESS-AUTHORITY-STATE-v2",
    authoritySetVersion: 1,
    authorityId: authority.authorityId,
    authorityKeyId: authority.keyId,
    challenge,
    chainId: ownership.chainId,
    validatorPublicKey: ownership.validatorPublicKey,
    signerInstanceId: ownership.signerInstanceId,
    consensusHeight: 12,
    consensusRound: 0,
    consensusOperationType: "prevote",
    operationId,
    requestDigest,
    generation: 4,
    journalDigest: "55".repeat(32),
    fenceEpoch: ownership.fenceEpoch,
    signerStatus: "ACTIVE",
    operationPhase: "INTENT_COMMITTED",
    resultDigest: null,
    statementSequence: 1,
    auditCheckpoint: "audit-test-1",
    resultCode: "STATE_OK",
    ownerEpoch: ownership.ownerEpoch,
    expectedFenceEpoch: ownership.fenceEpoch,
    ownerId: ownership.ownerId,
    transferId: ownership.transferId,
    ownershipRecordDigest: ownership.recordDigest,
    controlKeySetVersion: ownership.controlKeySetVersion,
    keyProviderId: ownership.keyProviderId,
    keyProviderAttestationDigest: attestation.attestationDigest,
    keyProviderSequence: attestation.providerSequence,
  };
  return {
    payload,
    canonicalPayloadHex: canonicalBytes(payload).toString("hex"),
    signature: signPayload(stateDomain, payload, authority),
  };
});

function makeStaleEpochQuorum(overrides) {
  return authorityKeys.slice(0, 3).map((authority) => {
    const base = statements.find(({ payload }) => payload.authorityId === authority.authorityId);
    const payload = { ...base.payload, ...overrides };
    return {
      payload,
      canonicalPayloadHex: canonicalBytes(payload).toString("hex"),
      signature: signPayload(stateDomain, payload, authority),
    };
  });
}

const staleEpochQuorums = {
  staleOwnerEpoch: {
    expectedOwnerEpoch: ownership.ownerEpoch,
    statements: makeStaleEpochQuorum({ ownerEpoch: ownership.ownerEpoch - 1 }),
  },
  staleFenceEpoch: {
    expectedFenceEpoch: ownership.fenceEpoch,
    statements: makeStaleEpochQuorum({
      fenceEpoch: ownership.fenceEpoch - 1,
      expectedFenceEpoch: ownership.fenceEpoch - 1,
    }),
  },
};

const replayedSequence = {
  expectedMinimumSequence: 2,
  statement: statements[0],
};
const duplicateAuthorityQuorum = [
  statements[0],
  statements[1],
  statements[0],
];
const divergentFourthAuthority = {
  expectedJournalDigest: statements[0].payload.journalDigest,
  statement: (() => {
    const authority = authorityKeys[3];
    const base = statements[3].payload;
    const payload = { ...base, journalDigest: "77".repeat(32) };
    return {
      payload,
      canonicalPayloadHex: canonicalBytes(payload).toString("hex"),
      signature: signPayload(stateDomain, payload, authority),
    };
  })(),
};

const output = {
  format: "snn-witness-v2-golden-vectors-draft-1",
  warning: "Deterministic TEST-ONLY keys. Never use these keys in production.",
  generator: "scripts/generate-witness-v2-golden-vectors.mjs",
  ownershipRecord: {
    domain: ownershipDomain,
    payload: ownership,
    canonicalPayloadHex: canonicalBytes(ownership).toString("hex"),
    digest: ownership.recordDigest,
    threshold: 3,
    signatures: ownershipSignatures,
  },
  keyProviderAttestation: {
    domain: attestationDomain,
    payload: attestation,
    canonicalPayloadHex: canonicalBytes(attestation).toString("hex"),
    digest: attestation.attestationDigest,
    signatures: [{ keyId: providerKey.keyId, signature: attestationSignature }],
  },
  authorityStateStatements: statements,
  validQuorumAuthorityIds: statements.slice(0, 3).map(({ payload }) => payload.authorityId),
  validFourOfFourQuorumAuthorityIds: statements.map(({ payload }) => payload.authorityId),
  negativeQuorums: staleEpochQuorums,
  negativeProviderAttestations,
  negativeAuthorityCases: {
    replayedSequence,
    duplicateAuthorityQuorum,
    divergentFourthAuthority,
  },
  negativeVectorExpectations: [
    { id: "stale-owner-epoch", expected: "reject", errorCode: "WITNESS_V2_OWNER_EPOCH_MISMATCH" },
    { id: "stale-fence-epoch", expected: "reject", errorCode: "WITNESS_V2_FENCE_EPOCH_MISMATCH" },
    { id: "provider-sequence-rollback", expected: "reject", errorCode: "WITNESS_V2_PROVIDER_SEQUENCE_ROLLBACK" },
    { id: "provider-fence-disabled", expected: "reject", errorCode: "WITNESS_V2_FENCE_NOT_ENFORCED" },
    { id: "provider-idempotency-disabled", expected: "reject", errorCode: "WITNESS_V2_IDEMPOTENCY_NOT_ENFORCED" },
    { id: "provider-challenge-mismatch", expected: "reject", errorCode: "WITNESS_V2_CHALLENGE_MISMATCH" },
    { id: "authority-sequence-replay", expected: "reject", errorCode: "WITNESS_V2_AUTHORITY_SEQUENCE_REPLAY" },
    { id: "duplicate-authority", expected: "reject", errorCode: "WITNESS_V2_DUPLICATE_AUTHORITY" },
    { id: "authority-equivocation", expected: "reject", errorCode: "WITNESS_V2_AUTHORITY_EQUIVOCATION" },
  ],
};
process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
