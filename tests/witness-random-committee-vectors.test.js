import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

// Independent JavaScript implementation of the ASCII-only candidate vector.
// This deliberately does not claim to be a general RFC 8785 implementation.
function canonicalAscii(value) {
  if (typeof value === "string" || typeof value === "boolean" || value === null) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalAscii).join(",")}]`;
  }
  assert.equal(typeof value, "object", "protocol JSON numbers and other values are forbidden");
  return `{${Object.keys(value).sort().map((key) =>
    `${JSON.stringify(key)}:${canonicalAscii(value[key])}`,
  ).join(",")}}`;
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

const authorities = Array.from({ length: 4 }, (_, index) => ({
  activatedAtHeight: String(101 + index),
  authorityId: `operator-${index + 1}`,
  expiresAtHeight: "999999",
  keyId: `witness-key-${index + 1}`,
  publicKey: (index + 1).toString(16).padStart(2, "0").repeat(32),
  state: "ACTIVE",
}));

const snapshot = {
  schema: "SNN-WITNESS-REGISTRY-SNAPSHOT-v1",
  version: "12",
  finalizedHeight: "8400",
  finalizedBlockHash: "1".repeat(64),
  authorities,
};

test("registry snapshot digest matches the published canonical vector", () => {
  const bytes = Buffer.from(canonicalAscii(snapshot), "utf8");
  const digest = sha256(Buffer.concat([
    Buffer.from("SNN-WITNESS-REGISTRY-SNAPSHOT-v1\n", "utf8"),
    bytes,
  ]));
  assert.equal(
    digest,
    "21abaa40bbe155ffc26d737d6514fc16d4cb7bf1b375404b1070d393944e6e79",
  );
});

test("operation context length and per-authority scores match the published vector", () => {
  const context = {
    schema: "SNN-WITNESS-OPERATION-CONTEXT-v1",
    chainId: "snn-testnet",
    genesisHash: "2".repeat(64),
    operationId: "3".repeat(64),
    requestDigest: "4".repeat(64),
    operationType: "INTENT",
    consensusHeight: "8401",
    consensusRound: "2",
    finalizedContextHash: "5".repeat(64),
    registryVersion: "12",
    registrySnapshotDigest: "21abaa40bbe155ffc26d737d6514fc16d4cb7bf1b375404b1070d393944e6e79",
    profileId: "WITNESS-4-3-v1",
    beaconId: "test-beacon-v1",
    beaconRound: "9001",
  };
  const contextBytes = Buffer.from(canonicalAscii(context), "utf8");
  assert.equal(contextBytes.length, 668);

  const beaconOutput = Buffer.from("66".repeat(32), "hex");
  const actual = authorities.map(({ authorityId }) => {
    const id = Buffer.from(authorityId, "utf8");
    const contextLength = Buffer.alloc(4);
    contextLength.writeUInt32BE(contextBytes.length);
    const idLength = Buffer.alloc(2);
    idLength.writeUInt16BE(id.length);
    const score = sha256(Buffer.concat([
      Buffer.from("SNN-WITNESS-COMMITTEE-SCORE-v1\n", "utf8"),
      contextLength,
      contextBytes,
      beaconOutput,
      idLength,
      id,
    ]));
    return { authorityId, score };
  }).sort((left, right) =>
    Buffer.compare(Buffer.from(left.score, "hex"), Buffer.from(right.score, "hex"))
      || Buffer.compare(Buffer.from(left.authorityId, "utf8"), Buffer.from(right.authorityId, "utf8")),
  );

  assert.deepEqual(actual, [
    { authorityId: "operator-1", score: "0443c54556fb445453dd768d1deab2563031b86bbe9a43cd66ebe039faa62784" },
    { authorityId: "operator-4", score: "7afdb2e41c6fe9626f394119945b50eb5fc1ec1fb76b93af83d5b974ff014334" },
    { authorityId: "operator-2", score: "8a372e89459de123f1ad1346cae13b9e93feca32e1e70d08ffd2bd3973a83527" },
    { authorityId: "operator-3", score: "ecb6ef1ffdbdafbbb0e8d2d8dae2fce3b14ce6ee2ed8c0f351e076f534a576cc" },
  ]);
  assert.deepEqual(actual.slice(0, 4).map(({ authorityId }) => authorityId), [
    "operator-1", "operator-4", "operator-2", "operator-3",
  ]);
});

test("candidate encoder rejects numeric JSON values", () => {
  assert.throws(() => canonicalAscii({ height: 8400 }), /protocol JSON numbers/);
});

test("candidate encoder rejects numeric JSON values", () => {
  assert.throws(() => canonicalAscii({ height: 8400 }), /protocol JSON numbers/);
});
