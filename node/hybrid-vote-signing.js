import { voteMessage } from "../chain/core.js";
import { signPqc, verifyPqc, PQC_PUBLIC_KEY_BYTES, PQC_SIGNATURE_BYTES, hybridVoteMessageBytes, HYBRID_VOTE_DOMAIN, HYBRID_VOTE_VERSION } from "../js/hybrid-pqc-bridge.js";

export { signPqc, verifyPqc, PQC_PUBLIC_KEY_BYTES, PQC_SIGNATURE_BYTES };

export { HYBRID_VOTE_DOMAIN, HYBRID_VOTE_VERSION } from "../js/hybrid-pqc-bridge.js";

export function hybridVoteMessage(chainId, type, height, round, blockHash) {
  const canonical = voteMessage(chainId, type, height, round, blockHash);
  return hybridVoteMessageBytes(canonical);
}

export function signVoteHybrid(secretKey, chainId, type, height, round, blockHash) {
  return signPqc(secretKey, hybridVoteMessage(chainId, type, height, round, blockHash));
}

export function verifyVoteHybrid(publicKeyHex, chainId, type, height, round, blockHash, signatureHex) {
  try {
    const result = verifyPqc(publicKeyHex, hybridVoteMessage(chainId, type, height, round, blockHash), signatureHex);
    return result === true;
  } catch {
    // Fail closed: any verifier error or missing signature is a hard rejection.
    return false;
  }
}

// Backwards-compatible helpers: accept either a ready message or vote fields.
export function signVotePqc(secretKey, ...args) {
  if (args.length === 1 && args[0] && typeof args[0] === "object" && !ArrayBuffer.isView(args[0]) && !(args[0] instanceof Uint8Array)) {
    const { chainId, type, height, round, blockHash } = args[0];
    if (chainId !== undefined) return signVoteHybrid(secretKey, chainId, type, height, round, blockHash);
    return signPqc(secretKey, args[0]);
  }
  if (args.length === 5) {
    const [chainId, type, height, round, blockHash] = args;
    return signVoteHybrid(secretKey, chainId, type, height, round, blockHash);
  }
  return signPqc(secretKey, args[0]);
}

export function verifyVotePqc(publicKeyHex, ...args) {
  // verifyVotePqc(pub, {chainId,type,height,round,blockHash}, sig)
  if (args.length === 2 && args[0] && typeof args[0] === "object" && !ArrayBuffer.isView(args[0]) && !(args[0] instanceof Uint8Array)) {
    const { chainId, type, height, round, blockHash } = args[0];
    return verifyVoteHybrid(publicKeyHex, chainId, type, height, round, blockHash, args[1]);
  }
  // verifyVotePqc(pub, chainId, type, height, round, blockHash, sig)
  if (args.length === 6) {
    const [chainId, type, height, round, blockHash, sig] = args;
    return verifyVoteHybrid(publicKeyHex, chainId, type, height, round, blockHash, sig);
  }
  // verifyVotePqc(pub, message, sig)
  return verifyPqc(publicKeyHex, args[0], args[1]);
}
