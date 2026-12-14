// Attach a locally accepted external-miner nonce to the exact candidate block.
// This module does not create jobs, expose a transport, or grant proposer/validator authority.
import { blockHashOf } from "../chain/core.js";
import { validateWork, PowError } from "../chain/pow.js";

function reject(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

export function attachAcceptedMiningWork(block, accepted, expectedTarget, chainId) {
  if (block === null || typeof block !== "object" || Array.isArray(block) ||
      accepted === null || typeof accepted !== "object" || Array.isArray(accepted)) {
    reject("MINING_CANDIDATE_INVALID", "Candidate block or accepted mining result is invalid.");
  }
  if (typeof chainId !== "string" || chainId.length < 1 ||
      typeof expectedTarget !== "bigint" || expectedTarget < 1n || expectedTarget >= (1n << 256n)) {
    reject("MINING_TARGET_INVALID", "Locally derived mining target or chain ID is invalid.");
  }

  // Bind the nonce to the exact locally assembled candidate. A miner cannot substitute
  // transactions, parent, timestamp, chain, height, or Merkle root in its response.
  for (const field of ["chainId", "height", "parentHash", "merkleRoot", "timestamp"]) {
    const expected = field === "chainId" ? chainId
      : field === "parentHash" ? block.prevHash
      : block[field];
    if (accepted[field] !== expected) {
      reject("MINING_CANDIDATE_MISMATCH", `Accepted work does not match candidate ${field}.`);
    }
  }
  if (accepted.work === null || typeof accepted.work !== "object" ||
      Object.keys(accepted.work).sort().join(",") !== "nonce,target" ||
      accepted.work.target !== expectedTarget.toString(16) ||
      !Number.isSafeInteger(accepted.work.nonce) || accepted.work.nonce < 0) {
    reject("MINING_WORK_INVALID", "Accepted mining work has invalid nonce or target fields.");
  }

  try {
    validateWork({
      chainId,
      height: block.height,
      parentHash: block.prevHash,
      merkleRoot: block.merkleRoot,
      timestamp: block.timestamp,
      target: expectedTarget,
      nonce: accepted.work.nonce,
    }, expectedTarget, chainId);
  } catch (error) {
    if (error instanceof PowError) reject(error.code, error.message);
    throw error;
  }

  const completed = {
    ...block,
    work: { nonce: accepted.work.nonce, target: expectedTarget.toString(16) },
  };
  completed.hash = blockHashOf(completed);
  return completed;
}
