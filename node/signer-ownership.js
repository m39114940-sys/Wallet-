// Validator ownership fencing: monotonic owner epochs and signing-key retirement.
//
// A validator may move its signing key to another device, but the previous key
// must stop authorizing signatures. Each transfer increments ownerEpoch and
// records independent authority approvals. A stale local record cannot override a
// higher epoch seen by the witness, which closes the rollback path.
import { verifyText } from "../chain/crypto.js";

const HEX64 = /^[0-9a-fA-F]{64}$/;
const SAFE_POSITIVE = (value) => Number.isSafeInteger(value) && value >= 1;

function fail(code, message = code) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function normalizeNow(value) {
  if (value === undefined || value === null) return Date.now();
  if (value instanceof Date) return value.getTime();
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) fail("OWNERSHIP_TRANSFER_INVALID_NOW");
    return value;
  }
  if (typeof value === "string" && /^-?\d+$/.test(value)) {
    const number = Number(value);
    if (!Number.isSafeInteger(number)) fail("OWNERSHIP_TRANSFER_INVALID_NOW");
    return number;
  }
  fail("OWNERSHIP_TRANSFER_INVALID_NOW");
}

function publicKeyFrom(value) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    return value.publicKey ?? value.publicKeyHex ?? value.key ?? value.signingPublicKey ?? value.authorityPublicKey ?? null;
  }
  return null;
}

function idFrom(value, publicKey) {
  if (value && typeof value === "object") {
    return value.authorityId ?? value.authority ?? value.id ?? value.keyId ?? publicKey;
  }
  return publicKey;
}

function signatureFrom(value) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    return value.signature ?? value.sig ?? value.value ?? value.approval ?? null;
  }
  return null;
}

function authorityEntries(input) {
  const sources = [];
  if (Array.isArray(input)) sources.push(...input);
  else if (input && typeof input === "object") {
    if (Array.isArray(input.authorities)) sources.push(...input.authorities);
    else if (Array.isArray(input.authorityPublicKeys)) sources.push(...input.authorityPublicKeys.map((key) => key));
    else if (Array.isArray(input.authorityKeys)) sources.push(...input.authorityKeys.map((key) => key));
    else if (Array.isArray(input.trustedAuthorities)) sources.push(...input.trustedAuthorities);
    else if (Array.isArray(input.keys)) sources.push(...input.keys);
  }
  const entries = [];
  for (const source of sources) {
    if (typeof source === "string") {
      if (!HEX64.test(source)) fail("OWNERSHIP_TRANSFER_INVALID_AUTHORITIES");
      entries.push({ id: source, publicKey: source });
    } else if (source && typeof source === "object") {
      const publicKey = publicKeyFrom(source);
      if (typeof publicKey !== "string" || !HEX64.test(publicKey)) {
        fail("OWNERSHIP_TRANSFER_INVALID_AUTHORITIES");
      }
      entries.push({ id: idFrom(source, publicKey), publicKey });
    } else {
      fail("OWNERSHIP_TRANSFER_INVALID_AUTHORITIES");
    }
  }
  return entries;
}

function validateRecord(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    fail("OWNERSHIP_RECORD_INVALID");
  }
  if (typeof record.validatorPublicKey !== "string" || !HEX64.test(record.validatorPublicKey)) {
    fail("OWNERSHIP_RECORD_INVALID");
  }
  if (!SAFE_POSITIVE(record.ownerEpoch)) {
    fail("OWNERSHIP_RECORD_INVALID");
  }
  if (typeof record.activeSigningPublicKey !== "string" || !HEX64.test(record.activeSigningPublicKey)) {
    fail("OWNERSHIP_RECORD_INVALID");
  }
  if (record.previousSigningPublicKey !== undefined && record.previousSigningPublicKey !== null &&
      (typeof record.previousSigningPublicKey !== "string" || !HEX64.test(record.previousSigningPublicKey))) {
    fail("OWNERSHIP_RECORD_INVALID");
  }
  if (record.authoritySignatures !== undefined && !Array.isArray(record.authoritySignatures)) {
    fail("OWNERSHIP_RECORD_INVALID");
  }
  return record;
}

export function validateOwnershipRecord(record) {
  return validateRecord(record);
}

export function isOwnershipRecord(record) {
  try {
    validateRecord(record);
    return true;
  } catch {
    return false;
  }
}

function chainIdFrom(record, options) {
  const chainId = options.chainId ?? options.chain ?? record?.chainId ?? record?.chain ?? record?.chainID;
  if (typeof chainId !== "string" || chainId.length < 1) {
    fail("OWNERSHIP_TRANSFER_INVALID_CHAIN_ID");
  }
  return chainId;
}

export async function transferOwnership(...args) {
  let record;
  let newSigningPublicKey;
  let authorityApprovals;
  let options = {};
  if (args.length === 1 && args[0] && typeof args[0] === "object" && !Array.isArray(args[0])) {
    ({ record, newSigningPublicKey, authorityApprovals, ...options } = args[0]);
  } else {
    [record, newSigningPublicKey, authorityApprovals, options = {}] = args;
    if (!options || typeof options !== "object" || Array.isArray(options)) options = {};
  }

  validateRecord(record);
  if (typeof newSigningPublicKey !== "string" || !HEX64.test(newSigningPublicKey)) {
    fail("OWNERSHIP_TRANSFER_INVALID_SIGNING_KEY");
  }
  if (newSigningPublicKey.toLowerCase() === record.activeSigningPublicKey.toLowerCase()) {
    fail("OWNERSHIP_TRANSFER_SAME_SIGNING_KEY");
  }

  const chainId = chainIdFrom(record, options);
  const validatorPublicKey = record.validatorPublicKey;
  const newEpoch = record.ownerEpoch + 1;
  if (!Number.isSafeInteger(newEpoch)) fail("OWNERSHIP_TRANSFER_INVALID_EPOCH");

  let authorities = authorityEntries(options.authorities ?? options.authorityPublicKeys ??
    options.authorityKeys ?? options.trustedAuthorities ?? options.authoritySet);
  if (!Array.isArray(authorityApprovals)) {
    fail("OWNERSHIP_TRANSFER_INVALID_APPROVALS");
  }

  // Fail closed: a transfer is authorized only by a caller-configured authority
  // set. Approvals never define the authority set they are checked against.
  if (authorities.length === 0) fail("OWNERSHIP_TRANSFER_INVALID_AUTHORITIES");

  const threshold = options.threshold ?? options.quorum ?? options.requiredApprovals;
  if (!SAFE_POSITIVE(threshold)) fail("OWNERSHIP_TRANSFER_INVALID_THRESHOLD");
  if (threshold > authorities.length) fail("OWNERSHIP_TRANSFER_INVALID_THRESHOLD");

  const message = `SNN-OWNER-TRANSFER-v1|${chainId}|${validatorPublicKey}|${newSigningPublicKey}|${newEpoch}`;

  const seen = new Set();
  const validSignatures = [];
  let validCount = 0;

  for (let index = 0; index < authorityApprovals.length; index += 1) {
    const rawApproval = authorityApprovals[index];
    const approval = typeof rawApproval === "string"
      ? { signature: rawApproval }
      : rawApproval;
    if (!approval || typeof approval !== "object" || Array.isArray(approval)) {
      fail("OWNERSHIP_TRANSFER_INVALID_APPROVAL");
    }

    let authorityPublicKey = publicKeyFrom(approval);
    const authorityIdHint = idFrom(approval, authorityPublicKey);
    let configured = null;

    if (authorityPublicKey && HEX64.test(authorityPublicKey)) {
      configured = authorities.find((entry) => entry.publicKey.toLowerCase() === authorityPublicKey.toLowerCase());
    } else {
      configured = authorities.find((entry) => String(entry.id) === String(authorityIdHint));
      authorityPublicKey = configured?.publicKey;
    }

    if (!configured) fail("OWNERSHIP_TRANSFER_UNKNOWN_AUTHORITY");
    if (typeof authorityPublicKey !== "string" || !HEX64.test(authorityPublicKey)) {
      fail("OWNERSHIP_TRANSFER_INVALID_AUTHORITIES");
    }

    const dedupeKey = String(configured.id ?? configured.publicKey).toLowerCase();
    if (seen.has(dedupeKey)) fail("OWNERSHIP_TRANSFER_DUPLICATE_AUTHORITY");
    seen.add(dedupeKey);

    const signature = signatureFrom(approval);
    if (typeof signature !== "string" || !/^[0-9a-fA-F]{128}$/.test(signature)) {
      fail("OWNERSHIP_TRANSFER_INVALID_SIGNATURE");
    }

    const valid = await verifyText(authorityPublicKey, message, signature);
    if (!valid) fail("OWNERSHIP_TRANSFER_INVALID_SIGNATURE");

    validCount += 1;
    validSignatures.push(signature);
  }

  if (validCount < threshold) fail("OWNERSHIP_TRANSFER_INSUFFICIENT_APPROVALS");

  return {
    validatorPublicKey,
    ownerEpoch: newEpoch,
    activeSigningPublicKey: newSigningPublicKey,
    previousSigningPublicKey: record.activeSigningPublicKey,
    changedAt: normalizeNow(options.now ?? options.changedAt),
    authoritySignatures: validSignatures,
  };
}

function witnessEpochFrom(record, input) {
  const candidates = [
    input?.epoch,
    input?.witnessEpoch,
    input?.witnessOwnerEpoch,
    input?.highWaterEpoch,
    input?.highestWitnessedOwnerEpoch,
    input?.witnessHighWater,
    input?.witnessHighWaterEpoch,
    record?.witnessOwnerEpoch,
    record?.witnessEpoch,
    record?.highWaterEpoch,
    record?.highestWitnessedOwnerEpoch,
    record?.witnessHighWater,
    record?.witnessHighWaterEpoch,
  ];
  for (const candidate of candidates) {
    if (candidate !== undefined && candidate !== null) return candidate;
  }
  return undefined;
}

export function assertSigningAllowed(input) {
  let record;
  let signingPublicKey;
  let epoch;
  let rest = {};
  if (arguments.length > 1) {
    [record, signingPublicKey, epoch, rest = {}] = arguments;
    if (!rest || typeof rest !== "object" || Array.isArray(rest)) rest = {};
  } else {
    ({ record, signingPublicKey, epoch, ...rest } = input ?? {});
  }

  validateRecord(record);
  if (typeof signingPublicKey !== "string" || !HEX64.test(signingPublicKey)) {
    fail("SIGNING_KEY_RETIRED");
  }

  const witnessedEpoch = witnessEpochFrom(record, { ...rest, epoch });

  // Durable witness high-water fencing: a validator may never sign or vote at an
  // epoch below the highest epoch already recorded for it, even after restart.
  const recordedHighWater = rest?.highWaterEpoch ?? rest?.witnessHighWater ??
    rest?.highestWitnessedEpoch ?? rest?.witnessHighWaterEpoch ?? rest?.highWater;
  if (recordedHighWater !== undefined && recordedHighWater !== null) {
    try {
      if (BigInt(recordedHighWater) > BigInt(record.ownerEpoch)) {
        fail("WITNESS_ROLLBACK");
      }
      if (epoch !== undefined && epoch !== null && BigInt(recordedHighWater) > BigInt(epoch)) {
        fail("WITNESS_ROLLBACK");
      }
    } catch (error) {
      if (error?.code === "WITNESS_ROLLBACK") throw error;
      fail("OWNER_EPOCH_STALE");
    }
  }

  // epoch is both the claimed signing epoch and, when supplied by the witness
  // path, the highest epoch observed by an independent authority.
  if (witnessedEpoch !== undefined) {
    let normalizedWitnessed;
    let normalizedRecord;
    try {
      normalizedWitnessed = BigInt(witnessedEpoch);
      normalizedRecord = BigInt(record.ownerEpoch);
    } catch {
      fail("OWNER_EPOCH_STALE");
    }
    if (normalizedWitnessed !== normalizedRecord) {
      // A higher witnessed epoch rejects stale local records (rollback).
      // A lower claimed epoch rejects stale signers.
      fail("OWNER_EPOCH_STALE");
    }
  }

  if (signingPublicKey.toLowerCase() !== record.activeSigningPublicKey.toLowerCase()) {
    fail("SIGNING_KEY_RETIRED");
  }
}

export default {
  transferOwnership,
  assertSigningAllowed,
  validateOwnershipRecord,
  isOwnershipRecord,
};
