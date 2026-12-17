import { createHash, randomBytes } from "node:crypto";

const HASH = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9:_-]{1,128}$/;
const MAX_PEERS = 7;
const MIN_PEERS = 3;
const MAX_CHALLENGE_TTL_MS = 120_000;

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function exactKeys(value, expected) {
  if (!isRecord(value)) return false;
  try {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return false;
    const keys = Reflect.ownKeys(value);
    if (keys.some((key) => typeof key !== "string")) return false;
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const actual = keys.slice().sort();
    const wanted = [...expected].sort();
    if (actual.length !== wanted.length || !actual.every((key, i) => key === wanted[i])) return false;
    return actual.every((key) => {
      const descriptor = descriptors[key];
      return descriptor && descriptor.enumerable === true &&
        Object.prototype.hasOwnProperty.call(descriptor, "value") &&
        descriptor.get === undefined && descriptor.set === undefined;
    });
  } catch {
    return false;
  }
}
function isSafeArray(value, maximumLength) {
  try {
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype ||
        value.length > maximumLength) return false;
    const keys = Reflect.ownKeys(value);
    if (keys.length !== value.length + 1 || !keys.includes("length")) return false;
    const descriptors = Object.getOwnPropertyDescriptors(value);
    for (let index = 0; index < value.length; index += 1) {
      const key = String(index);
      const descriptor = descriptors[key];
      if (!descriptor || !descriptor.enumerable ||
          !Object.prototype.hasOwnProperty.call(descriptor, "value") ||
          descriptor.get !== undefined || descriptor.set !== undefined) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function challengeBody({ chainId, epoch, issuedAt, expiresAt, nonce, selectionSeed, sampledPeerIds }) {
  return JSON.stringify(["SNN-MPM-CHALLENGE-v1", chainId, epoch, issuedAt, expiresAt, nonce, selectionSeed, sampledPeerIds]);
}
export function mobileChallengeId(challenge) {
  if (!isRecord(challenge)) fail("MPM_BAD_CHALLENGE", "Challenge must be an object.");
  return createHash("sha256").update(challengeBody(challenge)).digest("hex");
}
export function createMobileChallenge({
  chainId, epoch, issuedAt = Date.now(), expiresAt = issuedAt + 60_000,
  sampledPeerIds, selectionSeed, nonce = randomBytes(32).toString("hex"),
}) {
  if (typeof chainId !== "string" || chainId.length < 1 || chainId.length > 128 ||
      !Number.isSafeInteger(epoch) || epoch < 0 ||
      !Number.isSafeInteger(issuedAt) || issuedAt < 0 ||
      !Number.isSafeInteger(expiresAt) || expiresAt <= issuedAt ||
      expiresAt - issuedAt > MAX_CHALLENGE_TTL_MS ||
      typeof nonce !== "string" || !HASH.test(nonce) ||
      typeof selectionSeed !== "string" || !HASH.test(selectionSeed) ||
      !isSafeArray(sampledPeerIds, MAX_PEERS) ||
      sampledPeerIds.length < MIN_PEERS || sampledPeerIds.length > MAX_PEERS ||
      sampledPeerIds.some((id) => typeof id !== "string" || !ID.test(id)) ||
      new Set(sampledPeerIds).size !== sampledPeerIds.length) {
    fail("MPM_BAD_CHALLENGE", "Mobile participation challenge parameters are invalid.");
  }
  const body = {
    chainId, epoch, issuedAt, expiresAt, nonce, selectionSeed,
    sampledPeerIds: [...sampledPeerIds].sort(),
  };
  return Object.freeze({ ...body, challengeId: mobileChallengeId(body) });
}
export function mobileResponseMessage({ challengeId, chainId, epoch, nodeId, witnessIds }) {
  return ["SNN-MPM-RESPONSE-v1", challengeId, chainId, String(epoch), nodeId, [...witnessIds].sort().join(",")].join("|");
}
export function mobileWitnessMessage({ challengeId, nodeId, peerId }) {
  return ["SNN-MPM-WITNESS-v1", challengeId, nodeId, peerId].join("|");
}

/**
 * The signature verifier and stake lookup must come from the caller's trusted chain
 * context. seenChallenges is verifier-local only, not a network-wide replay barrier.
 */
export async function verifyMobileResponse({
  challenge, response, now = Date.now(), expectedChainId, minimumStake,
  stakeOf, verifySignature, verifyPeerSelection, seenChallenges = new Set(),
}) {
  const challengeKeys = ["chainId", "epoch", "issuedAt", "expiresAt", "nonce", "selectionSeed", "sampledPeerIds", "challengeId"];
  const responseKeys = ["challengeId", "chainId", "epoch", "nodeId", "witnesses", "signature"];
  if (!exactKeys(challenge, challengeKeys) || !exactKeys(response, responseKeys) ||
      !Number.isSafeInteger(now) || typeof expectedChainId !== "string" ||
      typeof minimumStake !== "bigint" || minimumStake <= 0n ||
      typeof stakeOf !== "function" || typeof verifySignature !== "function" ||
      typeof verifyPeerSelection !== "function" ||
      !(seenChallenges instanceof Set)) {
    fail("MPM_BAD_INPUT", "Mobile participation verification input is invalid.");
  }
  const rebuilt = createMobileChallenge({
    chainId: challenge.chainId, epoch: challenge.epoch, issuedAt: challenge.issuedAt,
    expiresAt: challenge.expiresAt, nonce: challenge.nonce, selectionSeed: challenge.selectionSeed,
    sampledPeerIds: challenge.sampledPeerIds,
  });
  if (rebuilt.challengeId !== challenge.challengeId || challenge.chainId !== expectedChainId ||
      now < challenge.issuedAt || now > challenge.expiresAt) {
    fail("MPM_CHALLENGE_INVALID", "Challenge is altered, for another chain, or outside its validity window.");
  }
  if (seenChallenges.has(challenge.challengeId)) {
    fail("MPM_REPLAY", "This challenge was already consumed or is being verified by this verifier.");
  }
  // Reserve synchronously before the first await so concurrent submissions cannot race.
  seenChallenges.add(challenge.challengeId);
  try {
    if (response.challengeId !== challenge.challengeId || response.chainId !== challenge.chainId ||
        response.epoch !== challenge.epoch || typeof response.nodeId !== "string" ||
        !ID.test(response.nodeId) || challenge.sampledPeerIds.includes(response.nodeId) ||
        !isSafeArray(response.witnesses, MAX_PEERS) ||
        typeof response.signature !== "string" || response.signature.length < 1 ||
        response.witnesses.length > challenge.sampledPeerIds.length) {
      fail("MPM_BAD_RESPONSE", "Mobile participation response is malformed or does not match its challenge.");
    }
    let selectionValid = false;
    try { selectionValid = await verifyPeerSelection(challenge); }
    catch { selectionValid = false; }
    if (selectionValid !== true) fail("MPM_BAD_SELECTION", "Peer sample is not valid for the finalized epoch seed and candidate registry.");
    let stake;
    try { stake = await stakeOf(response.nodeId); }
    catch { fail("MPM_STAKE_UNAVAILABLE", "Stake state could not be verified."); }
    if (typeof stake !== "bigint" || stake < minimumStake) {
      fail("MPM_INSUFFICIENT_STAKE", "Node does not meet the required participation stake.");
    }
    const witnessIds = [];
    const witnessSet = new Set();
    for (const witness of response.witnesses) {
      if (!exactKeys(witness, ["peerId", "signature"]) ||
          typeof witness.peerId !== "string" || !challenge.sampledPeerIds.includes(witness.peerId) ||
          witnessSet.has(witness.peerId) || typeof witness.signature !== "string" ||
          witness.signature.length < 1) {
        fail("MPM_BAD_WITNESS", "Witness list contains an invalid, duplicate, or unselected peer.");
      }
      witnessSet.add(witness.peerId);
      witnessIds.push(witness.peerId);
    }
    const requiredWitnesses = Math.ceil((2 * challenge.sampledPeerIds.length) / 3);
    if (witnessIds.length < requiredWitnesses) {
      fail("MPM_WITNESS_QUORUM", "Not enough independently signed peer witnesses.");
    }
    let nodeSignatureValid = false;
    try {
      nodeSignatureValid = await verifySignature(response.nodeId, mobileResponseMessage({
        challengeId: response.challengeId, chainId: response.chainId, epoch: response.epoch,
        nodeId: response.nodeId, witnessIds,
      }), response.signature);
    } catch { nodeSignatureValid = false; }
    if (nodeSignatureValid !== true) fail("MPM_BAD_NODE_SIGNATURE", "Node participation signature is invalid.");
    for (const witness of response.witnesses) {
      let valid = false;
      try {
        valid = await verifySignature(witness.peerId, mobileWitnessMessage({
          challengeId: response.challengeId, nodeId: response.nodeId, peerId: witness.peerId,
        }), witness.signature);
      } catch { valid = false; }
      if (valid !== true) fail("MPM_BAD_WITNESS_SIGNATURE", "A peer witness signature is invalid.");
    }
    return Object.freeze({
      accepted: true, nodeId: response.nodeId, challengeId: challenge.challengeId,
      epoch: challenge.epoch, verifiedWitnesses: witnessIds.length, requiredWitnesses,
      stake, replayProtection: "local-verifier-only",
    });
  } catch (error) {
    // Failed verification must not permanently consume a challenge.
    seenChallenges.delete(challenge.challengeId);
    throw error;
  }
}
