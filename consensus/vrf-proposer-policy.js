// VRF proposer selection policy layer.
//
// This module is intentionally opt-in. The legacy proposerFor(...) rule in
// chain/weights.js remains the default and is unchanged. VRF proposer selection
// is used only when consensus.vrfProposer.enabled is explicitly true.
//
// The VRF code is reused from chain/vrf.js and consensus/vrf.js. No new
// cryptographic primitive is introduced here.

import { proposerFor as legacyProposerFor } from "../chain/weights.js";
import { prove, verify, publicKeyFromSecret } from "../consensus/vrf.js";

function fail(code, message = code) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function isPlainObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function readEnabled(config) {
  if (config === true) return true;
  if (config === false || config === null || config === undefined) return false;
  if (!isPlainObject(config)) return false;
  if (typeof config.enabled === "boolean") return config.enabled;
  if (isPlainObject(config.vrfProposer)) return readEnabled(config.vrfProposer);
  if (isPlainObject(config.consensus)) return readEnabled(config.consensus);
  return false;
}

export function isVrfProposerEnabled(config) {
  return readEnabled(config);
}

export function vrfProposerEnabled(config) {
  return readEnabled(config);
}

export function normalizeVrfProposerConfig(config = {}) {
  if (config === null || config === undefined) config = {};
  if (!isPlainObject(config)) fail("VRF_PROPOSER_CONFIG_INVALID");
  if (Object.hasOwn(config, "enabled") && typeof config.enabled !== "boolean") {
    fail("VRF_PROPOSER_CONFIG_INVALID");
  }
  if (isPlainObject(config.vrfProposer) && Object.hasOwn(config.vrfProposer, "enabled") && typeof config.vrfProposer.enabled !== "boolean") {
    fail("VRF_PROPOSER_CONFIG_INVALID");
  }
  if (isPlainObject(config.consensus) && Object.hasOwn(config.consensus, "enabled") && typeof config.consensus.enabled !== "boolean") {
    fail("VRF_PROPOSER_CONFIG_INVALID");
  }
  const enabled = readEnabled(config);
  if (typeof enabled !== "boolean") fail("VRF_PROPOSER_CONFIG_INVALID");
  return Object.freeze({ enabled });
}

export function vrfProposerAlpha({ chainId, genesisHash, height, round, seed } = {}) {
  if (typeof chainId !== "string" || chainId.length === 0) fail("VRF_PROPOSER_CHAIN_ID_MISSING");
  if (!Number.isInteger(height) || height < 0) fail("VRF_PROPOSER_HEIGHT_INVALID");
  if (!Number.isInteger(round) || round < 0) fail("VRF_PROPOSER_ROUND_INVALID");
  if (typeof seed !== "string" || seed.length === 0) fail("VRF_PROPOSER_SEED_MISSING");
  const parts = ["SNN-VRF-PROPOSER-v1", chainId];
  if (typeof genesisHash === "string" && genesisHash.length > 0) parts.push(genesisHash);
  parts.push(String(height), String(round), seed);
  return parts.join("|");
}

function candidatePublicKey(candidate) {
  return candidate?.publicKey ?? candidate?.public_key ?? candidate?.id ?? candidate?.validator ?? candidate?.validatorId ?? null;
}

function candidateProof(candidate) {
  return candidate?.proof ?? candidate?.vrfProof ?? candidate?.vrf_proof ?? null;
}

function candidateSecret(candidate) {
  return candidate?.secretKey ?? candidate?.secret_key ?? candidate?.sk ?? null;
}

export function proveVrfProposer(input = {}) {
  const { secretKey: skInput, publicKey: pkInput, ...rest } = input;
  const secretKey = skInput ?? candidateSecret(input);
  if (typeof secretKey !== "string" || secretKey.length === 0) fail("VRF_PROPOSER_SECRET_MISSING");
  const alpha = vrfProposerAlpha(rest);
  const { proof, output } = prove(secretKey, alpha);
  const publicKey = (typeof pkInput === "string" && pkInput.length > 0)
    ? pkInput
    : publicKeyFromSecret(secretKey);
  if (typeof publicKey !== "string" || publicKey.length === 0) fail("VRF_PROPOSER_KEY_MISSING");
  return { publicKey, proof, output, alpha };
}

export function verifyVrfProposerProof(input = {}) {
  const publicKey = candidatePublicKey(input);
  const proof = candidateProof(input);
  if (typeof publicKey !== "string" || publicKey.length === 0) fail("VRF_PROPOSER_KEY_MISSING");
  if (typeof proof !== "string" || proof.length === 0) fail("VRF_PROPOSER_PROOF_MISSING");
  const alpha = vrfProposerAlpha(input);
  let output;
  try {
    output = verify(publicKey, alpha, proof);
  } catch {
    fail("VRF_PROPOSER_PROOF_INVALID");
  }
  if (typeof output !== "string" || output.length === 0) fail("VRF_PROPOSER_PROOF_INVALID");
  return output;
}

export function selectVrfProposer(input = {}) {
  const {
    candidates, proofs, validators, list,
    chainId, genesisHash, height, round, seed,
    ...rest
  } = input;
  const source = Array.isArray(candidates) ? candidates
    : Array.isArray(proofs) ? proofs
    : Array.isArray(validators) ? validators
    : Array.isArray(list) ? list
    : null;
  if (!Array.isArray(source) || source.length === 0) fail("VRF_PROPOSER_CANDIDATES_MISSING");

  const alphaInput = { chainId, genesisHash, height, round, seed, ...rest };
  const verified = source.map((candidate) => {
    const pk = candidatePublicKey(candidate);
    if (typeof pk !== "string" || pk.length === 0) fail("VRF_PROPOSER_KEY_MISSING");
    let proof = candidateProof(candidate);
    if ((typeof proof !== "string" || proof.length === 0) && candidateSecret(candidate)) {
      const proved = proveVrfProposer({ secretKey: candidateSecret(candidate), publicKey: pk, ...alphaInput });
      proof = proved.proof;
    }
    const output = verifyVrfProposerProof({ publicKey: pk, proof, ...alphaInput });
    return { publicKey: pk, output };
  });

  verified.sort((a, b) => {
    if (a.output < b.output) return -1;
    if (a.output > b.output) return 1;
    if (a.publicKey < b.publicKey) return -1;
    if (a.publicKey > b.publicKey) return 1;
    return 0;
  });
  return verified[0].publicKey;
}

function normalizeArgs(args) {
  if (args && typeof args === "object" && !Array.isArray(args) && (args.weights !== undefined || args.config !== undefined || args.options !== undefined || args.enabled !== undefined)) {
    const config = args.config ?? args.options ?? args;
    return {
      weights: args.weights ?? args.stakes ?? null,
      height: args.height,
      round: args.round,
      config,
      candidates: args.candidates ?? args.proofs ?? args.validators ?? args.list,
      chainId: args.chainId,
      genesisHash: args.genesisHash,
      seed: args.seed,
      ...args,
    };
  }
  // positional: (weights, height, round, configOrOptions)
  const [weights, height, round, fourth, fifth] = args;
  const configCandidate = isPlainObject(fourth) ? fourth : (isPlainObject(fifth) ? fifth : fourth);
  const extra = isPlainObject(fifth) ? fifth : (isPlainObject(fourth) ? {} : (isPlainObject(fourth) ? fourth : {}));
  return {
    weights,
    height,
    round,
    config: configCandidate,
    candidates: Array.isArray(fourth) ? fourth : (Array.isArray(fifth) ? fifth : undefined),
    chainId: extra.chainId ?? configCandidate.chainId,
    genesisHash: extra.genesisHash ?? configCandidate.genesisHash,
    seed: extra.seed ?? configCandidate.seed,
    ...extra,
    ...configCandidate,
  };
}

export function selectProposer(...args) {
  const normalized = normalizeArgs(args);
  const { weights, height, round } = normalized;
  const config = normalized.config;
  const enabled = isVrfProposerEnabled(config);

  if (!enabled) {
    if (weights instanceof Map) return legacyProposerFor(weights, height, round);
    if (isPlainObject(weights)) return legacyProposerFor(new Map(Object.entries(weights)), height, round);
    if (Array.isArray(weights)) {
      const map = new Map();
      for (const entry of weights) {
        if (Array.isArray(entry) && entry.length >= 2) map.set(entry[0], entry[1]);
        else if (entry && typeof entry === "object") map.set(entry.id ?? entry.key ?? entry.validator, entry.weight ?? entry.stake ?? 1);
      }
      return legacyProposerFor(map, height, round);
    }
    fail("VRF_PROPOSER_WEIGHTS_INVALID");
  }

  const candidates = normalized.candidates ?? normalized.validators ?? normalized.proofs;
  if (Array.isArray(candidates) && candidates.length > 0) {
    return selectVrfProposer({
      candidates,
      chainId: normalized.chainId,
      genesisHash: normalized.genesisHash,
      height,
      round,
      seed: normalized.seed,
    });
  }

  // Enabled but no proofs supplied: prove locally from validator secret keys if present.
  const validatorList = Array.isArray(weights) ? weights : null;
  if (Array.isArray(validatorList) && validatorList.length > 0 && validatorList.every((v) => candidateSecret(v))) {
    return selectVrfProposer({
      candidates: validatorList,
      chainId: normalized.chainId,
      genesisHash: normalized.genesisHash,
      height,
      round,
      seed: normalized.seed,
    });
  }

  fail("VRF_PROPOSER_PROOFS_MISSING");
}

export function proposerForWithPolicy(...args) {
  return selectProposer(...args);
}

export function selectProposerSequence(input = {}) {
  const { weights, startHeight = 0, heights, rounds = 1, config, ...rest } = input;
  const output = [];
  const heightList = Array.isArray(heights) ? heights : Array.from({ length: rounds }, (_, i) => startHeight + i);
  for (const height of heightList) {
    output.push(selectProposer(weights, height, 0, config, rest));
  }
  return output;
}

// Aliases for compatibility with different expected naming.
export const proposerSequence = selectProposerSequence;
export const selectProposers = selectProposerSequence;
export const selectProposerList = selectProposerSequence;
export const vrfProposerSelect = selectVrfProposer;
export const verifyVrfProposer = verifyVrfProposerProof;
