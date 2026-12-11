// Canonical v1 Witness command-body codec.
// Authorization proofs are carried opaquely. This module never treats them as valid.
import { WITNESS_COMMAND_PROTOCOL } from "./witness-command-envelope.js";

const MAX_BODY_BYTES = 16 * 1024;
const MAX_PROOF_BYTES = 4096;
const IDENTIFIER = /^[A-Za-z0-9._:-]{1,128}$/;
const HASH_BYTES = 32;
const TAGS = WITNESS_COMMAND_PROTOCOL.commandTags;

function fail(message) {
  const error = new TypeError(message);
  error.code = "WITNESS_BODY_NON_CANONICAL";
  throw error;
}
function bytes(value, name, exactLength) {
  if (!(Buffer.isBuffer(value) || value instanceof Uint8Array)) fail(`${name} must be bytes`);
  const result = Buffer.from(value);
  if (exactLength !== undefined && result.length !== exactLength) fail(`${name} must be ${exactLength} bytes`);
  return result;
}
function identifier(value, name) {
  if (typeof value !== "string" || !IDENTIFIER.test(value)) fail(`invalid ${name}`);
  return Buffer.from(value, "ascii");
}
function u64(value, name) {
  if (typeof value !== "bigint" || value < 0n || value > 0xffffffffffffffffn) {
    fail(`${name} must be an unsigned 64-bit bigint`);
  }
  return value;
}
function proof(value) {
  const result = bytes(value, "authorizationProof");
  if (result.length < 1 || result.length > MAX_PROOF_BYTES) fail("authorizationProof length is invalid");
  return result;
}
function writeU32(value) {
  const out = Buffer.alloc(4); out.writeUInt32BE(value); return out;
}
function writeU64(value) {
  const out = Buffer.alloc(8); out.writeBigUInt64BE(value); return out;
}
function field(value) { return Buffer.concat([writeU32(value.length), value]); }
function common(command) {
  return [
    bytes(command.validatorPublicKey, "validatorPublicKey", HASH_BYTES),
    field(identifier(command.signerInstanceId, "signerInstanceId")),
    bytes(command.operationId, "operationId", HASH_BYTES),
    writeU64(u64(command.expectedStateVersion, "expectedStateVersion")),
  ];
}
function bodyParts(tag, command) {
  const parts = common(command);
  switch (tag) {
    case TAGS.ENROLL:
      return [...parts, bytes(command.initialJournalDigest, "initialJournalDigest", HASH_BYTES),
        field(proof(command.authorizationProof))];
    case TAGS.ADVANCE:
      return [...parts,
        writeU64(u64(command.expectedOwnerEpoch, "expectedOwnerEpoch")),
        writeU64(u64(command.expectedJournalGeneration, "expectedJournalGeneration")),
        bytes(command.expectedJournalDigest, "expectedJournalDigest", HASH_BYTES),
        bytes(command.nextJournalDigest, "nextJournalDigest", HASH_BYTES),
        field(proof(command.authorizationProof))];
    case TAGS.TRANSFER:
      return [...parts,
        writeU64(u64(command.expectedOwnerEpoch, "expectedOwnerEpoch")),
        writeU64(u64(command.expectedJournalGeneration, "expectedJournalGeneration")),
        bytes(command.expectedJournalDigest, "expectedJournalDigest", HASH_BYTES),
        field(identifier(command.proposedOwnerSignerInstanceId, "proposedOwnerSignerInstanceId")),
        field(proof(command.authorizationProof))];
    case TAGS.REVOKE:
      if (!Number.isInteger(command.reasonCode) || command.reasonCode < 0 || command.reasonCode > 65535) {
        fail("reasonCode must be u16");
      }
      { const reason = Buffer.alloc(2); reason.writeUInt16BE(command.reasonCode);
        return [...parts,
          writeU64(u64(command.expectedOwnerEpoch, "expectedOwnerEpoch")),
          writeU64(u64(command.expectedJournalGeneration, "expectedJournalGeneration")),
          bytes(command.expectedJournalDigest, "expectedJournalDigest", HASH_BYTES),
          reason, field(proof(command.authorizationProof))]; }
    case TAGS.RECOVER: {
      const commitment = command.expectedStateCommitment === null
        ? Buffer.from([0])
        : Buffer.concat([Buffer.from([1]), bytes(command.expectedStateCommitment, "expectedStateCommitment", HASH_BYTES)]);
      return [...parts, commitment,
        field(identifier(command.proposedOwnerSignerInstanceId, "proposedOwnerSignerInstanceId")),
        writeU64(u64(command.proposedOwnershipEpoch, "proposedOwnershipEpoch")),
        writeU64(u64(command.recoveredJournalGeneration, "recoveredJournalGeneration")),
        bytes(command.recoveredJournalDigest, "recoveredJournalDigest", HASH_BYTES),
        bytes(command.recoveryEvidenceCommitment, "recoveryEvidenceCommitment", HASH_BYTES),
        field(proof(command.authorizationProof))];
    }
    case TAGS.CHALLENGE:
      if (bytes(command.startupChallenge, "startupChallenge", HASH_BYTES).every((byte) => byte === 0)) {
        fail("startupChallenge must be non-zero");
      }
      return [...parts,
        writeU64(u64(command.expectedOwnerEpoch, "expectedOwnerEpoch")),
        writeU64(u64(command.expectedJournalGeneration, "expectedJournalGeneration")),
        bytes(command.expectedJournalDigest, "expectedJournalDigest", HASH_BYTES),
        bytes(command.startupChallenge, "startupChallenge", HASH_BYTES),
        field(proof(command.authorizationProof))];
    case TAGS.RECONCILE:
      if (bytes(command.startupChallenge, "startupChallenge", HASH_BYTES).every((byte) => byte === 0)) {
        fail("startupChallenge must be non-zero");
      }
      if (bytes(command.reconciliationDigest, "reconciliationDigest", HASH_BYTES).every((byte) => byte === 0)) {
        fail("reconciliationDigest must be non-zero");
      }
      return [...parts,
        writeU64(u64(command.expectedOwnerEpoch, "expectedOwnerEpoch")),
        writeU64(u64(command.expectedJournalGeneration, "expectedJournalGeneration")),
        bytes(command.expectedJournalDigest, "expectedJournalDigest", HASH_BYTES),
        bytes(command.startupChallenge, "startupChallenge", HASH_BYTES),
        bytes(command.reconciliationDigest, "reconciliationDigest", HASH_BYTES),
        field(proof(command.authorizationProof))];
    default: fail("unknown Witness command tag");
  }
}

class Reader {
  constructor(input) { this.input = bytes(input, "body"); this.offset = 0; }
  take(length, name) {
    if (!Number.isSafeInteger(length) || length < 0 || this.offset + length > this.input.length) fail(`truncated ${name}`);
    const value = Buffer.from(this.input.subarray(this.offset, this.offset + length));
    this.offset += length; return value;
  }
  u16(name) { return this.take(2, name).readUInt16BE(); }
  u32(name) { return this.take(4, name).readUInt32BE(); }
  u64(name) { return this.take(8, name).readBigUInt64BE(); }
  fixed(name) { return this.take(HASH_BYTES, name); }
  field(name, max = MAX_BODY_BYTES) {
    const length = this.u32(`${name} length`);
    if (length > max) fail(`${name} exceeds its maximum length`);
    return this.take(length, name);
  }
  id(name) {
    const raw = this.field(name, 128);
    const value = raw.toString("ascii");
    if (!IDENTIFIER.test(value) || !Buffer.from(value, "ascii").equals(raw)) fail(`invalid ${name}`);
    return value;
  }
  proof() {
    const raw = this.field("authorizationProof", MAX_PROOF_BYTES);
    if (raw.length === 0) fail("authorizationProof is empty");
    return raw;
  }
  finish() { if (this.offset !== this.input.length) fail("trailing bytes in Witness command body"); }
}
function decodeCommon(reader) {
  return {
    validatorPublicKey: reader.fixed("validatorPublicKey"),
    signerInstanceId: reader.id("signerInstanceId"),
    operationId: reader.fixed("operationId"),
    expectedStateVersion: reader.u64("expectedStateVersion"),
  };
}

export function encodeWitnessCommandBody(commandTag, command) {
  const parts = bodyParts(commandTag, command);
  const result = Buffer.concat(parts);
  if (result.length > MAX_BODY_BYTES) fail("Witness command body exceeds 16 KiB");
  return result;
}

export function decodeWitnessCommandBody(commandTag, input) {
  const reader = new Reader(input);
  if (reader.input.length > MAX_BODY_BYTES) fail("Witness command body exceeds 16 KiB");
  const command = decodeCommon(reader);
  switch (commandTag) {
    case TAGS.ENROLL:
      Object.assign(command, {
        initialJournalDigest: reader.fixed("initialJournalDigest"),
        authorizationProof: reader.proof(),
      }); break;
    case TAGS.ADVANCE:
      Object.assign(command, {
        expectedOwnerEpoch: reader.u64("expectedOwnerEpoch"),
        expectedJournalGeneration: reader.u64("expectedJournalGeneration"),
        expectedJournalDigest: reader.fixed("expectedJournalDigest"),
        nextJournalDigest: reader.fixed("nextJournalDigest"),
        authorizationProof: reader.proof(),
      }); break;
    case TAGS.TRANSFER:
      Object.assign(command, {
        expectedOwnerEpoch: reader.u64("expectedOwnerEpoch"),
        expectedJournalGeneration: reader.u64("expectedJournalGeneration"),
        expectedJournalDigest: reader.fixed("expectedJournalDigest"),
        proposedOwnerSignerInstanceId: reader.id("proposedOwnerSignerInstanceId"),
        authorizationProof: reader.proof(),
      }); break;
    case TAGS.REVOKE:
      Object.assign(command, {
        expectedOwnerEpoch: reader.u64("expectedOwnerEpoch"),
        expectedJournalGeneration: reader.u64("expectedJournalGeneration"),
        expectedJournalDigest: reader.fixed("expectedJournalDigest"),
        reasonCode: reader.u16("reasonCode"),
        authorizationProof: reader.proof(),
      }); break;
    case TAGS.RECOVER: {
      const marker = reader.take(1, "expectedStateCommitment marker")[0];
      if (marker !== 0 && marker !== 1) fail("invalid optional commitment marker");
      Object.assign(command, {
        expectedStateCommitment: marker === 0 ? null : reader.fixed("expectedStateCommitment"),
        proposedOwnerSignerInstanceId: reader.id("proposedOwnerSignerInstanceId"),
        proposedOwnershipEpoch: reader.u64("proposedOwnershipEpoch"),
        recoveredJournalGeneration: reader.u64("recoveredJournalGeneration"),
        recoveredJournalDigest: reader.fixed("recoveredJournalDigest"),
        recoveryEvidenceCommitment: reader.fixed("recoveryEvidenceCommitment"),
        authorizationProof: reader.proof(),
      }); break;
    }
    case TAGS.CHALLENGE:
      Object.assign(command, {
        expectedOwnerEpoch: reader.u64("expectedOwnerEpoch"),
        expectedJournalGeneration: reader.u64("expectedJournalGeneration"),
        expectedJournalDigest: reader.fixed("expectedJournalDigest"),
        startupChallenge: reader.fixed("startupChallenge"),
        authorizationProof: reader.proof(),
      }); break;
    case TAGS.RECONCILE:
      Object.assign(command, {
        expectedOwnerEpoch: reader.u64("expectedOwnerEpoch"),
        expectedJournalGeneration: reader.u64("expectedJournalGeneration"),
        expectedJournalDigest: reader.fixed("expectedJournalDigest"),
        startupChallenge: reader.fixed("startupChallenge"),
        reconciliationDigest: reader.fixed("reconciliationDigest"),
        authorizationProof: reader.proof(),
      }); break;
    default: fail("unknown Witness command tag");
  }
  reader.finish();
  const canonical = encodeWitnessCommandBody(commandTag, command);
  if (!canonical.equals(reader.input)) fail("non-canonical Witness command body");
  return Object.freeze(command);
}

export const WITNESS_COMMAND_BODY_LIMITS = Object.freeze({
  maxBodyBytes: MAX_BODY_BYTES,
  maxAuthorizationProofBytes: MAX_PROOF_BYTES,
  fixedHashBytes: HASH_BYTES,
});
