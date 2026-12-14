// Deterministic per-operation network committee derivation.
// This module verifies injected finalized-snapshot and distributed-beacon proofs;
// it does NOT implement a beacon, authenticate a registry by itself, or activate signing.
import { createHash } from "node:crypto";

const HASH = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const SNAPSHOT_SCHEMA = "SNN-WITNESS-REGISTRY-SNAPSHOT-v1";
const CONTEXT_SCHEMA = "SNN-WITNESS-OPERATION-CONTEXT-v1";
const SCORE_DOMAIN = Buffer.from("SNN-WITNESS-COMMITTEE-SCORE-v1\n", "utf8");
const SNAPSHOT_DOMAIN = Buffer.from("SNN-WITNESS-REGISTRY-SNAPSHOT-v1\n", "utf8");

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function exactKeys(value, keys) {
  return value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).sort().join("|") === keys.slice().sort().join("|");
}

// Restricted canonical JSON for the ASCII-only v1 protocol schemas.
// Numeric JSON values, undefined, exotic prototypes and non-ASCII identifiers are rejected.
function canonicalAscii(value) {
  if (typeof value === "string") {
    if (!/^[\x20-\x7e]*$/.test(value)) fail("WITNESS_COMMITTEE_NON_ASCII_STRING");
    return JSON.stringify(value);
  }
  if (typeof value === "boolean" || value === null) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalAscii).join(",")}]`;
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) {
    fail("WITNESS_COMMITTEE_NON_CANONICAL_VALUE");
  }
  const keys = Object.keys(value);
  if (keys.some((key) => !/^[\x20-\x7e]+$/.test(key))) fail("WITNESS_COMMITTEE_NON_ASCII_KEY");
  return `{${keys.sort().map((key) =>
    `${JSON.stringify(key)}:${canonicalAscii(value[key])}`,
  ).join(",")}}`;
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function validateSnapshot(snapshot) {
  if (!exactKeys(snapshot, ["schema", "version", "finalizedHeight", "finalizedBlockHash", "authorities"]) ||
      snapshot.schema !== SNAPSHOT_SCHEMA ||
      !/^(0|[1-9][0-9]*)$/.test(snapshot.version ?? "") ||
      !/^(0|[1-9][0-9]*)$/.test(snapshot.finalizedHeight ?? "") ||
      !HASH.test(snapshot.finalizedBlockHash ?? "") ||
      !Array.isArray(snapshot.authorities) || snapshot.authorities.length < 4 ||
      snapshot.authorities.length > 100_000) {
    fail("WITNESS_COMMITTEE_REGISTRY_SNAPSHOT_INVALID");
  }
  const height = BigInt(snapshot.finalizedHeight);
  const registryVersion = BigInt(snapshot.version);
  if (registryVersion < 1n || registryVersion > BigInt(Number.MAX_SAFE_INTEGER)) {
    fail("WITNESS_COMMITTEE_REGISTRY_VERSION_INVALID");
  }
  const ids = new Set();
  const keyIds = new Set();
  const publicKeys = new Set();
  let previousId = null;
  for (const authority of snapshot.authorities) {
    if (!exactKeys(authority, [
      "authorityId", "keyId", "publicKey", "activatedAtHeight", "expiresAtHeight", "state",
    ]) ||
        !ID.test(authority.authorityId ?? "") ||
        !ID.test(authority.keyId ?? "") ||
        !HASH.test(authority.publicKey ?? "") ||
        !/^(0|[1-9][0-9]*)$/.test(authority.activatedAtHeight ?? "") ||
        !/^(0|[1-9][0-9]*)$/.test(authority.expiresAtHeight ?? "") ||
        authority.state !== "ACTIVE" ||
        BigInt(authority.activatedAtHeight) > height ||
        BigInt(authority.expiresAtHeight) <= height ||
        ids.has(authority.authorityId) || keyIds.has(authority.keyId) ||
        publicKeys.has(authority.publicKey) ||
        (previousId !== null && previousId >= authority.authorityId)) {
      fail("WITNESS_COMMITTEE_REGISTRY_AUTHORITY_INVALID");
    }
    ids.add(authority.authorityId);
    keyIds.add(authority.keyId);
    publicKeys.add(authority.publicKey);
    previousId = authority.authorityId;
  }
  return Object.freeze({
    version: snapshot.version,
    finalizedHeight: snapshot.finalizedHeight,
    digest: sha256(Buffer.concat([
      SNAPSHOT_DOMAIN,
      Buffer.from(canonicalAscii(snapshot), "utf8"),
    ])),
  });
}

function validateContext(context, snapshotDigest, snapshotVersion) {
  if (!exactKeys(context, [
    "schema", "chainId", "genesisHash", "operationId", "requestDigest",
    "operationType", "consensusHeight", "consensusRound", "finalizedContextHash",
    "registryVersion", "registrySnapshotDigest", "profileId", "beaconId", "beaconRound",
  ]) ||
      context.schema !== CONTEXT_SCHEMA ||
      !ID.test(context.chainId ?? "") ||
      !HASH.test(context.genesisHash ?? "") ||
      !HASH.test(context.operationId ?? "") ||
      !HASH.test(context.requestDigest ?? "") ||
      !["INTENT", "SIGNATURE_RESULT"].includes(context.operationType) ||
      !/^(0|[1-9][0-9]*)$/.test(context.consensusHeight ?? "") ||
      !/^(0|[1-9][0-9]*)$/.test(context.consensusRound ?? "") ||
      !HASH.test(context.finalizedContextHash ?? "") ||
      context.registryVersion !== snapshotVersion ||
      context.registrySnapshotDigest !== snapshotDigest ||
      context.profileId !== "WITNESS-4-3-v1" ||
      !ID.test(context.beaconId ?? "") ||
      !/^(0|[1-9][0-9]*)$/.test(context.beaconRound ?? "")) {
    fail("WITNESS_COMMITTEE_OPERATION_CONTEXT_INVALID");
  }
  return Buffer.from(canonicalAscii(context), "utf8");
}

function assertDisjoint(fixedAuthoritySet, selected) {
  if (!fixedAuthoritySet || !Array.isArray(fixedAuthoritySet.authorities) ||
      fixedAuthoritySet.authorities.length !== 4) {
    fail("WITNESS_COMMITTEE_FIXED_SET_INVALID");
  }
  for (const field of ["authorityId", "keyId", "publicKey"]) {
    const fixed = new Set(fixedAuthoritySet.authorities.map((entry) => entry?.[field]));
    if (selected.some((entry) => fixed.has(entry[field]))) {
      fail("WITNESS_COMMITTEE_CROSS_GROUP_OVERLAP");
    }
  }
}

// All honest signers must call the same verifier implementations against the same
// finalized chain state and approved beacon public parameters. A callback returning
// true is a trust boundary, not proof that a production beacon is deployed.
export function deriveWitnessNetworkCommittee({
  context,
  registrySnapshot,
  beaconOutput,
  beaconProof,
  fixedAuthoritySet,
  verifyFinalizedSnapshot,
  verifyDistributedBeaconProof,
}) {
  if (!beaconProof || typeof beaconProof !== "object" || Array.isArray(beaconProof) ||
      Object.getPrototypeOf(beaconProof) !== Object.prototype ||
      typeof verifyFinalizedSnapshot !== "function" ||
      typeof verifyDistributedBeaconProof !== "function") {
    fail("WITNESS_COMMITTEE_TRUST_VERIFIERS_REQUIRED");
  }
  const snapshotMeta = validateSnapshot(registrySnapshot);
  if (context?.registrySnapshotDigest !== snapshotMeta.digest ||
      context?.registryVersion !== snapshotMeta.version) {
    fail("WITNESS_COMMITTEE_REGISTRY_DIGEST_MISMATCH");
  }
  const contextBytes = validateContext(context, snapshotMeta.digest, snapshotMeta.version);
  // INTENT and SIGNATURE_RESULT are phases of one signing operation. The
  // selected committee must not change merely because the operation advances
  // from pre-sign authorization to post-sign result authorization.
  const committeeSeedContext = { ...context };
  delete committeeSeedContext.operationType;
  const committeeSeedBytes = Buffer.from(canonicalAscii(committeeSeedContext), "utf8");
  if (typeof beaconOutput !== "string" || !HASH.test(beaconOutput)) {
    fail("WITNESS_COMMITTEE_BEACON_OUTPUT_INVALID");
  }
  let snapshotAccepted = false;
  let beaconAccepted = false;
  try {
    snapshotAccepted = verifyFinalizedSnapshot({
      snapshot: structuredClone(registrySnapshot),
      digest: snapshotMeta.digest,
      finalizedHeight: snapshotMeta.finalizedHeight,
      finalizedBlockHash: registrySnapshot.finalizedBlockHash,
    }) === true;
    beaconAccepted = verifyDistributedBeaconProof({
      context: structuredClone(context),
      contextBytes: Buffer.from(contextBytes),
      beaconOutput,
      proof: structuredClone(beaconProof),
    }) === true;
  } catch {
    fail("WITNESS_COMMITTEE_PROOF_VERIFICATION_FAILED");
  }
  if (!snapshotAccepted) fail("WITNESS_COMMITTEE_REGISTRY_NOT_FINALIZED");
  if (!beaconAccepted) fail("WITNESS_COMMITTEE_BEACON_PROOF_INVALID");

  const output = Buffer.from(beaconOutput, "hex");
  const contextLength = Buffer.alloc(4);
  contextLength.writeUInt32BE(committeeSeedBytes.length);
  const scored = registrySnapshot.authorities.map((authority) => {
    const id = Buffer.from(authority.authorityId, "utf8");
    const idLength = Buffer.alloc(2);
    idLength.writeUInt16BE(id.length);
    const score = sha256(Buffer.concat([
      SCORE_DOMAIN, contextLength, committeeSeedBytes, output, idLength, id,
    ]));
    return { authority, score };
  });
  scored.sort((left, right) =>
    Buffer.compare(Buffer.from(left.score, "hex"), Buffer.from(right.score, "hex")) ||
    Buffer.compare(Buffer.from(left.authority.authorityId, "utf8"), Buffer.from(right.authority.authorityId, "utf8")),
  );
  const selected = scored.slice(0, 4).map(({ authority }) => Object.freeze({ ...authority }));
  assertDisjoint(fixedAuthoritySet, selected);
  const certificate = Object.freeze({
    protocol: "SNN-WITNESS-NETWORK-COMMITTEE-4-3-v1",
    operationId: context.operationId,
    requestDigest: context.requestDigest,
    operationType: context.operationType,
    profileId: context.profileId,
    registryVersion: snapshotMeta.version,
    registrySnapshotDigest: snapshotMeta.digest,
    beaconId: context.beaconId,
    beaconRound: context.beaconRound,
    beaconOutput,
    beaconProofDigest: sha256(Buffer.from(canonicalAscii(beaconProof), "utf8")),
    selectedAuthorityIds: Object.freeze(selected.map((entry) => entry.authorityId)),
    committeeSize: 4,
    threshold: 3,
  });
  const networkAuthoritySet = Object.freeze({
    version: Number(snapshotMeta.version),
    authorities: Object.freeze(selected.map((authority) => Object.freeze({
      authorityId: authority.authorityId,
      keyId: authority.keyId,
      publicKey: authority.publicKey,
      revoked: false,
    }))),
  });
  return Object.freeze({
    certificate,
    authorities: Object.freeze(selected),
    networkAuthoritySet,
    rankedAuthorityIds: Object.freeze(scored.map(({ authority }) => authority.authorityId)),
  });
}
