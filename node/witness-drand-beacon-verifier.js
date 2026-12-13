// Verifies a chained drand BLS12-381 beacon against pinned chain parameters.
// The trusted anchor and expected round MUST come from finalized SmartNode consensus state.
// This module performs no network fetch and never chooses a replacement beacon round.
import { createHash } from "node:crypto";
import { bls12_381 } from "@noble/curves/bls12-381.js";

const HASH = /^[0-9a-f]{64}$/;
const PUBLIC_KEY = /^[0-9a-f]{96}$/;
const SIGNATURE = /^[0-9a-f]{192}$/;
const DRAND_DST = "BLS_SIG_BLS12381G2_XMD:SHA-256_SSWU_RO_NUL_";
const MAX_CHAIN_STEPS = 256;

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function plain(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype;
}

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function roundBytes(round) {
  if (!Number.isSafeInteger(round) || round < 1) fail("DRAND_ROUND_INVALID");
  const out = Buffer.alloc(8);
  out.writeBigUInt64BE(BigInt(round));
  return out;
}

function verifyRound({ previousSignature, signature, round, publicKey }) {
  if (!SIGNATURE.test(previousSignature ?? "") || !SIGNATURE.test(signature ?? "")) {
    return false;
  }
  const messageDigest = createHash("sha256")
    .update(Buffer.concat([Buffer.from(previousSignature, "hex"), roundBytes(round)]))
    .digest();
  const messagePoint = bls12_381.longSignatures.hash(messageDigest, DRAND_DST);
  return bls12_381.longSignatures.verify(
    Buffer.from(signature, "hex"),
    messagePoint,
    Buffer.from(publicKey, "hex"),
  );
}

export function createDrandChainedBeaconVerifier({
  chainHash,
  beaconId,
  publicKey,
  resolveExpectedRound,
  getFinalizedBeaconAnchor,
}) {
  if (!HASH.test(chainHash ?? "") ||
      typeof beaconId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(beaconId) ||
      !PUBLIC_KEY.test(publicKey ?? "") ||
      typeof resolveExpectedRound !== "function" ||
      typeof getFinalizedBeaconAnchor !== "function") {
    throw new TypeError("pinned drand chain parameters and finalized-consensus callbacks are required");
  }
  // Validate the pinned BLS public key once at construction.
  try {
    bls12_381.longSignatures.verify(
      Buffer.alloc(96),
      bls12_381.longSignatures.hash(Buffer.from("SNN-DRAND-PUBLIC-KEY-CHECK", "utf8"), DRAND_DST),
      Buffer.from(publicKey, "hex"),
    );
  } catch {
    throw new TypeError("drand BLS public key encoding is invalid");
  }

  return Object.freeze({
    async verify({ context, beaconOutput, proof }) {
      try {
        if (!plain(context) || context.beaconId !== beaconId ||
            !/^(0|[1-9][0-9]*)$/.test(context.beaconRound ?? "") ||
            !HASH.test(beaconOutput ?? "") ||
            !plain(proof) ||
            Object.keys(proof).sort().join("|") !== "beaconId|beacons|chainHash" ||
            proof.beaconId !== beaconId || proof.chainHash !== chainHash ||
            !Array.isArray(proof.beacons) || proof.beacons.length < 1 ||
            proof.beacons.length > MAX_CHAIN_STEPS) {
          return false;
        }
        const expectedRound = await resolveExpectedRound(structuredClone(context));
        const targetRound = Number(context.beaconRound);
        if (!Number.isSafeInteger(expectedRound) || expectedRound < 1 ||
            expectedRound !== targetRound) return false;

        const anchor = await getFinalizedBeaconAnchor(structuredClone(context));
        if (!plain(anchor) ||
            Object.keys(anchor).sort().join("|") !== "chainHash|round|signature" ||
            anchor.chainHash !== chainHash ||
            !Number.isSafeInteger(anchor.round) || anchor.round < 0 ||
            !SIGNATURE.test(anchor.signature ?? "")) return false;

        const stepCount = targetRound - anchor.round;
        if (stepCount < 1 || stepCount > MAX_CHAIN_STEPS ||
            proof.beacons.length !== stepCount) return false;

        let previousRound = anchor.round;
        let previousSignature = anchor.signature;
        for (const beacon of proof.beacons) {
          if (!plain(beacon) ||
              Object.keys(beacon).sort().join("|") !== "previousSignature|round|signature" ||
              !Number.isSafeInteger(beacon.round) ||
              beacon.round !== previousRound + 1 ||
              beacon.previousSignature !== previousSignature ||
              !verifyRound({
                previousSignature,
                signature: beacon.signature,
                round: beacon.round,
                publicKey,
              })) return false;
          previousRound = beacon.round;
          previousSignature = beacon.signature;
        }
        return sha256(Buffer.from(previousSignature, "hex")) === beaconOutput;
      } catch {
        return false;
      }
    },
  });
}

export const DRAND_CHAINED_BEACON_PROTOCOL = Object.freeze({
  scheme: "pedersen-bls-chained",
  curve: "BLS12-381",
  publicKeyGroup: "G1",
  signatureGroup: "G2",
  hashToCurveDomain: DRAND_DST,
  maxChainSteps: MAX_CHAIN_STEPS,
});
