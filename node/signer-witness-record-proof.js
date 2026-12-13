import { createHash } from "node:crypto";
import { verifyCometBFTLightBlockUpdate } from "./cometbft-light-client.js";

const HASH_HEX = /^[0-9a-f]{64}$/;
const IDENTIFIER = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_U64 = (1n << 64n) - 1n;

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function exactKeys(value, expected, name) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).sort().join("|") !== [...expected].sort().join("|")) {
    fail(`WITNESS_PROOF_${name.toUpperCase()}_SCHEMA_INVALID`);
  }
}

function decodeBase64(value, name, length = 32) {
  if (typeof value !== "string" || value.length === 0) fail(`WITNESS_PROOF_${name.toUpperCase()}_INVALID`);
  const decoded = Buffer.from(value, "base64");
  if (decoded.toString("base64") !== value || (length !== null && decoded.length !== length)) {
    fail(`WITNESS_PROOF_${name.toUpperCase()}_INVALID`);
  }
  return decoded;
}

// CometBFT serialises Header.AppHash (libs/bytes.HexBytes) as upper-case hex in
// JSON, while ABCI proof payloads carry base64. Accept only the canonical form.
const COMETBFT_HASH_HEX = /^[0-9A-F]{64}$/;

function decodeCometBFTHexBytes(value, name) {
  if (typeof value !== "string" || !COMETBFT_HASH_HEX.test(value)) fail(`WITNESS_PROOF_${name.toUpperCase()}_INVALID`);
  return Buffer.from(value, "hex");
}

function decodeHex(value, name, length = 32) {
  if (typeof value !== "string" || !HASH_HEX.test(value)) fail(`WITNESS_PROOF_${name.toUpperCase()}_INVALID`);
  const decoded = Buffer.from(value, "hex");
  if (decoded.length !== length) fail(`WITNESS_PROOF_${name.toUpperCase()}_INVALID`);
  return decoded;
}

function uint64(value, name) {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value)) {
    fail(`WITNESS_PROOF_${name.toUpperCase()}_INVALID`);
  }
  const parsed = BigInt(value);
  if (parsed < 0n || parsed > MAX_U64) fail(`WITNESS_PROOF_${name.toUpperCase()}_INVALID`);
  return parsed;
}

function expectedUint64(value, name) {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) fail(`WITNESS_EXPECTED_${name.toUpperCase()}_INVALID`);
    return BigInt(value);
  }
  if (typeof value === "bigint") {
    if (value < 0n || value > MAX_U64) fail(`WITNESS_EXPECTED_${name.toUpperCase()}_INVALID`);
    return value;
  }
  if (typeof value === "string") return uint64(value, `expected_${name}`);
  fail(`WITNESS_EXPECTED_${name.toUpperCase()}_INVALID`);
}

function u16(value) {
  const out = Buffer.alloc(2);
  out.writeUInt16BE(value);
  return out;
}

function u32(value) {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value);
  return out;
}

function u64(value) {
  const out = Buffer.alloc(8);
  out.writeBigUInt64BE(value);
  return out;
}

function field(value) {
  if (value.length > 0xffffffff) fail("WITNESS_PROOF_FIELD_TOO_LARGE");
  return Buffer.concat([u32(value.length), value]);
}

function identifier(value, name) {
  if (typeof value !== "string" || !IDENTIFIER.test(value)) fail(`WITNESS_PROOF_${name.toUpperCase()}_INVALID`);
  return Buffer.from(value, "ascii");
}

function hashDomain(domain, ...parts) {
  const hash = createHash("sha256");
  hash.update(Buffer.from(domain, "ascii"));
  for (const part of parts) hash.update(part);
  return hash.digest();
}

function canonicalRecordBytes(record) {
  if (!Number.isInteger(record.schema_version) || ![2, 3].includes(record.schema_version)) {
    fail("WITNESS_PROOF_RECORD_SCHEMA_VERSION_UNSUPPORTED");
  }
  const chain = identifier(record.chain_id, "record_chain_id");
  const publicKey = decodeBase64(record.validator_public_key, "validator_public_key");
  if (![1, 2].includes(record.status)) fail("WITNESS_PROOF_RECORD_STATUS_INVALID");
  const owner = identifier(record.owner_signer_instance_id, "owner_signer_instance_id");
  const epoch = uint64(record.ownership_epoch, "ownership_epoch");
  const generation = uint64(record.journal_generation, "journal_generation");
  const journalDigest = decodeBase64(record.journal_digest, "journal_digest");
  const auditSequence = uint64(record.audit_sequence, "audit_sequence");
  const transitionDigest = decodeBase64(record.last_transition_digest, "last_transition_digest");
  const operationId = decodeBase64(record.last_operation_id, "last_operation_id");
  const startupChallenge = decodeBase64(record.startup_challenge, "startup_challenge");
  const challengeSequence = uint64(record.startup_challenge_sequence, "startup_challenge_sequence");
  const reconciliationDigest = record.schema_version === 3
    ? decodeBase64(record.reconciliation_digest, "reconciliation_digest")
    : null;
  return Buffer.concat([
    u16(record.schema_version),
    field(chain),
    publicKey,
    Buffer.from([record.status]),
    field(owner),
    u64(epoch),
    u64(generation),
    journalDigest,
    u64(auditSequence),
    transitionDigest,
    operationId,
    startupChallenge,
    u64(challengeSequence),
    ...(record.schema_version === 3 ? [reconciliationDigest] : []),
  ]);
}

function verifyMerklePath(leaf, index, total, siblings) {
  let current = Buffer.from(leaf);
  let position = index;
  let width = total;
  let stepIndex = 0;
  while (width > 1n) {
    if (position % 2n === 1n) {
      if (stepIndex >= siblings.length || siblings[stepIndex].sibling_on_left !== true) {
        fail("WITNESS_PROOF_MERKLE_LEFT_SIBLING_INVALID");
      }
      const sibling = decodeBase64(siblings[stepIndex].sibling, "merkle_sibling");
      current = hashDomain("SNN-WITNESS-MERKLE-NODE-v1", sibling, current);
      stepIndex++;
    } else if (position + 1n < width) {
      if (stepIndex >= siblings.length || siblings[stepIndex].sibling_on_left !== false) {
        fail("WITNESS_PROOF_MERKLE_RIGHT_SIBLING_INVALID");
      }
      const sibling = decodeBase64(siblings[stepIndex].sibling, "merkle_sibling");
      current = hashDomain("SNN-WITNESS-MERKLE-NODE-v1", current, sibling);
      stepIndex++;
    }
    position /= 2n;
    width = width / 2n + width % 2n;
  }
  if (stepIndex !== siblings.length) fail("WITNESS_PROOF_MERKLE_UNUSED_SIBLING");
  return current;
}

/**
 * Verify a Witness record inclusion proof against the complete application
 * root. This does not verify a CometBFT commit; use verifyWitnessCommitProof
 * to bind the returned AppHash to a light-client-verified header.
 */
export function verifyWitnessRecordProof(proof, expected) {
  exactKeys(proof, [
    "version", "chain_id", "height", "record", "index", "total", "siblings",
    "records_root", "operations_root", "conflicts_root", "app_hash",
  ], "proof");
  if (proof.version !== 1) fail("WITNESS_PROOF_VERSION_UNSUPPORTED");
  const proofHeight = uint64(proof.height, "height");
  if (proofHeight === 0n) fail("WITNESS_PROOF_HEIGHT_INVALID");
  if (!expected || typeof expected !== "object" || expected.chainId !== proof.chain_id ||
      !IDENTIFIER.test(expected.chainId ?? "") ||
      typeof expected.signerInstanceId !== "string" || !IDENTIFIER.test(expected.signerInstanceId)) {
    fail("WITNESS_PROOF_EXPECTED_IDENTITY_INVALID");
  }
  const expectedPublicKey = decodeHex(expected.validatorPublicKey, "expected_validator_public_key");
  const expectedJournalDigest = decodeHex(expected.journalDigest, "expected_journal_digest");
  const expectedChallenge = decodeHex(expected.startupChallenge, "expected_startup_challenge");
  if (expectedChallenge.every((byte) => byte === 0)) fail("WITNESS_EXPECTED_STARTUP_CHALLENGE_ZERO");
  const expectedEpoch = expectedUint64(expected.ownershipEpoch, "ownership_epoch");
  const expectedGeneration = expectedUint64(expected.journalGeneration, "journal_generation");
  if (expectedEpoch === 0n) fail("WITNESS_EXPECTED_OWNERSHIP_EPOCH_ZERO");

  const record = proof.record;
  const recordKeys = [
    "schema_version", "chain_id", "validator_public_key", "status",
    "owner_signer_instance_id", "ownership_epoch", "journal_generation",
    "journal_digest", "audit_sequence", "last_transition_digest",
    "last_operation_id", "startup_challenge", "startup_challenge_sequence",
    ...(record?.schema_version === 3 ? ["reconciliation_digest"] : []),
  ];
  exactKeys(record, recordKeys, "record");
  const reconciliationMatches = record.schema_version === 3
    ? typeof expected.reconciliationDigest === "string" &&
      HASH_HEX.test(expected.reconciliationDigest) &&
      expected.reconciliationDigest !== "0".repeat(64) &&
      decodeBase64(record.reconciliation_digest, "reconciliation_digest")
        .equals(Buffer.from(expected.reconciliationDigest, "hex"))
    : expected.reconciliationDigest === undefined;
  if (![2, 3].includes(record.schema_version) || record.chain_id !== expected.chainId ||
      record.status !== 1 || record.owner_signer_instance_id !== expected.signerInstanceId ||
      !decodeBase64(record.validator_public_key, "validator_public_key").equals(expectedPublicKey) ||
      uint64(record.ownership_epoch, "ownership_epoch") !== expectedEpoch ||
      uint64(record.journal_generation, "journal_generation") !== expectedGeneration ||
      !decodeBase64(record.journal_digest, "journal_digest").equals(expectedJournalDigest) ||
      !decodeBase64(record.startup_challenge, "startup_challenge").equals(expectedChallenge) ||
      uint64(record.audit_sequence, "audit_sequence") === 0n ||
      uint64(record.startup_challenge_sequence, "startup_challenge_sequence") !==
        uint64(record.audit_sequence, "audit_sequence") || !reconciliationMatches) {
    fail("WITNESS_PROOF_RECORD_EXPECTATION_MISMATCH");
  }

  const index = uint64(proof.index, "index");
  const total = uint64(proof.total, "total");
  if (total === 0n || index >= total || !Array.isArray(proof.siblings) || proof.siblings.length > 64) {
    fail("WITNESS_PROOF_TREE_DIMENSIONS_INVALID");
  }
  for (const step of proof.siblings) {
    exactKeys(step, ["sibling", "sibling_on_left"], "merkle_step");
    if (typeof step.sibling_on_left !== "boolean") fail("WITNESS_PROOF_MERKLE_DIRECTION_INVALID");
  }

  const chain = Buffer.from(proof.chain_id, "ascii");
  const key = hashDomain("SNN-WITNESS-RECORD-KEY-v1", field(chain), expectedPublicKey);
  const commitment = hashDomain("SNN-WITNESS-RECORD-v1", canonicalRecordBytes(record));
  const leaf = hashDomain("SNN-WITNESS-RECORD-LEAF-v1", key, commitment);
  const recordsRoot = verifyMerklePath(leaf, index, total, proof.siblings);
  const expectedRecordsRoot = decodeBase64(proof.records_root, "records_root");
  const operationsRoot = decodeBase64(proof.operations_root, "operations_root");
  const conflictsRoot = decodeBase64(proof.conflicts_root, "conflicts_root");
  const appHash = decodeBase64(proof.app_hash, "app_hash");
  if (!recordsRoot.equals(expectedRecordsRoot)) fail("WITNESS_PROOF_RECORDS_ROOT_MISMATCH");

  const calculatedAppHash = hashDomain(
    "SNN-WITNESS-APP-v1",
    field(chain),
    recordsRoot,
    operationsRoot,
    conflictsRoot,
  );
  if (!calculatedAppHash.equals(appHash)) fail("WITNESS_PROOF_APP_HASH_MISMATCH");
  return Object.freeze({
    ok: true,
    appHash: appHash.toString("hex"),
    stateHeight: proofHeight.toString(),
    ownershipEpoch: expectedEpoch.toString(),
    journalGeneration: expectedGeneration.toString(),
  });
}

export function assertWitnessProofMatchesHeader(recordProof, header, expectedChainId) {
  if (!header || typeof header !== "object" || header.chain_id !== expectedChainId) {
    fail("WITNESS_PROOF_HEADER_CHAIN_MISMATCH");
  }
  const headerHeight = uint64(String(header.height), "header_height");
  const stateHeight = uint64(recordProof?.height, "height");
  if (headerHeight === 0n || headerHeight - 1n !== stateHeight) {
    fail("WITNESS_PROOF_HEADER_HEIGHT_MISMATCH");
  }
  const headerAppHash = decodeCometBFTHexBytes(header.app_hash, "header_app_hash");
  const proofAppHash = decodeBase64(recordProof.app_hash, "app_hash");
  if (!headerAppHash.equals(proofAppHash)) fail("WITNESS_PROOF_HEADER_APP_HASH_MISMATCH");
  return Object.freeze({ headerHeight: headerHeight.toString(), stateHeight: stateHeight.toString() });
}

/**
 * Verify both layers: a CometBFT light-client update against an out-of-band
 * trusted LightBlock, then the record membership proof against that verified
 * header's previous-height AppHash. Trust options and current time are explicit.
 */
export function verifyWitnessCommitProof({
  recordProof,
  trustedLightBlock,
  untrustedLightBlock,
  options,
  now,
  expected,
}) {
  const verdict = verifyCometBFTLightBlockUpdate({
    trusted: trustedLightBlock,
    untrusted: untrustedLightBlock,
    options,
    now,
  });
  if (!verdict.ok) fail("WITNESS_PROOF_COMETBFT_LIGHT_CLIENT_REJECTED");
  const recordResult = verifyWitnessRecordProof(recordProof, expected);
  const header = untrustedLightBlock.signed_header.header;
  const heightResult = assertWitnessProofMatchesHeader(recordProof, header, expected.chainId);
  return Object.freeze({ ...recordResult, ...heightResult });
}
