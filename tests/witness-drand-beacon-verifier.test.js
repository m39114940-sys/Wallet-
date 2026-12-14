import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { bls12_381 } from "@noble/curves/bls12-381.js";
import { createDrandChainedBeaconVerifier } from "../node/witness-drand-beacon-verifier.js";

const bls = bls12_381.longSignatures;
const chainHash = "1".repeat(64);
const beaconId = "drand-chain-test";
const { secretKey, publicKey } = bls.keygen();
const publicKeyHex = Buffer.from(publicKey.toBytes()).toString("hex");
const anchorSignature = "ab".repeat(96);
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
  registrySnapshotDigest: "6".repeat(64),
  profileId: "WITNESS-4-3-v1",
  beaconId,
  beaconRound: "102",
};

function signBeacon(round, previousSignature) {
  const roundBytes = Buffer.alloc(8);
  roundBytes.writeBigUInt64BE(BigInt(round));
  const digest = createHash("sha256")
    .update(Buffer.concat([Buffer.from(previousSignature, "hex"), roundBytes]))
    .digest();
  const messagePoint = bls.hash(digest, "BLS_SIG_BLS12381G2_XMD:SHA-256_SSWU_RO_NUL_");
  return Buffer.from(bls.sign(messagePoint, secretKey).toBytes()).toString("hex");
}

function fixture() {
  const first = signBeacon(101, anchorSignature);
  const second = signBeacon(102, first);
  return {
    beaconOutput: createHash("sha256").update(Buffer.from(second, "hex")).digest("hex"),
    proof: {
      chainHash,
      beaconId,
      beacons: [
        { round: "101", previousSignature: anchorSignature, signature: first },
        { round: "102", previousSignature: first, signature: second },
      ],
    },
  };
}

function verifier(overrides = {}) {
  return createDrandChainedBeaconVerifier({
    chainHash,
    beaconId,
    publicKey: publicKeyHex,
    resolveExpectedRound: async () => 102,
    getFinalizedBeaconAnchor: async () => ({
      chainHash,
      round: 100,
      signature: anchorSignature,
    }),
    ...overrides,
  });
}

test("verifies a contiguous chained BLS12-381 beacon proof from a finalized anchor", async () => {
  const input = fixture();
  assert.equal(await verifier().verify({ context, ...input }), true);
});

test("rejects a beacon signature changed after generation", async () => {
  const input = fixture();
  const altered = {
    ...input,
    proof: {
      ...input.proof,
      beacons: input.proof.beacons.map((beacon, index) =>
        index === 1 ? { ...beacon, signature: "00".repeat(96) } : beacon),
    },
  };
  assert.equal(await verifier().verify({ context, ...altered }), false);
});

test("rejects a gap or reordered round in the beacon chain", async () => {
  const input = fixture();
  const gap = {
    ...input,
    proof: { ...input.proof, beacons: input.proof.beacons.map((beacon, index) =>
      index === 0 ? { ...beacon, round: "102" } : beacon) },
  };
  assert.equal(await verifier().verify({ context, ...gap }), false);
});

test("rejects a previous-signature link that does not match the finalized chain", async () => {
  const input = fixture();
  const broken = {
    ...input,
    proof: { ...input.proof, beacons: input.proof.beacons.map((beacon, index) =>
      index === 1 ? { ...beacon, previousSignature: "cd".repeat(96) } : beacon) },
  };
  assert.equal(await verifier().verify({ context, ...broken }), false);
});

test("rejects a round that is not the consensus-assigned round", async () => {
  const input = fixture();
  const wrongRound = verifier({ resolveExpectedRound: async () => 103 });
  assert.equal(await wrongRound.verify({ context, ...input }), false);
});

test("rejects a different chain hash and a substituted randomness output", async () => {
  const input = fixture();
  assert.equal(await verifier().verify({
    context,
    ...input,
    proof: { ...input.proof, chainHash: "9".repeat(64) },
  }), false);
  assert.equal(await verifier().verify({
    context,
    ...input,
    beaconOutput: "8".repeat(64),
  }), false);
});

test("fails closed when the finalized anchor is unavailable or malformed", async () => {
  const input = fixture();
  const unavailable = verifier({ getFinalizedBeaconAnchor: async () => { throw new Error("offline"); } });
  assert.equal(await unavailable.verify({ context, ...input }), false);
  const malformed = verifier({ getFinalizedBeaconAnchor: async () => ({
    chainHash, round: 100, signature: "00",
  }) });
  assert.equal(await malformed.verify({ context, ...input }), false);
});
