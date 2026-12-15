// Verify the approved hybrid Witness authorization shape: two independent 3-of-4 quorums.
// This is an isolated verifier primitive only. It is not wired into the signer runtime,
// does not establish real-world operator independence, and must not be treated as activation.
import { verifyWitnessReceiptQuorum } from "./witness-authority-receipts.js";

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function validateSet(set, label) {
  if (!set || typeof set !== "object" || Array.isArray(set) ||
      !Number.isSafeInteger(set.version) || set.version < 1 ||
      !Array.isArray(set.authorities) || set.authorities.length !== 4) {
    fail(`WITNESS_DUAL_QUORUM_${label}_SET_INVALID`);
  }
  return set.authorities;
}

function assertDisjoint(fixedAuthorities, networkAuthorities) {
  const dimensions = ["authorityId", "keyId", "publicKey"];
  for (const field of dimensions) {
    const fixed = new Set(fixedAuthorities.map((authority) => authority?.[field]));
    if (networkAuthorities.some((authority) => fixed.has(authority?.[field]))) {
      fail("WITNESS_DUAL_QUORUM_GROUP_OVERLAP");
    }
  }
}

function expectedForSet(expected, version) {
  if (!expected || typeof expected !== "object" || Array.isArray(expected) ||
      Object.hasOwn(expected, "authoritySetVersion")) {
    fail("WITNESS_DUAL_QUORUM_EXPECTATION_INVALID");
  }
  return Object.freeze({ ...expected, authoritySetVersion: version });
}

export function verifyWitnessDualQuorum({
  fixedAuthoritySet,
  networkAuthoritySet,
  fixedReceipts,
  networkReceipts,
  expected,
}) {
  const fixedAuthorities = validateSet(fixedAuthoritySet, "FIXED");
  const networkAuthorities = validateSet(networkAuthoritySet, "NETWORK");
  assertDisjoint(fixedAuthorities, networkAuthorities);

  // Verify each group against its own versioned registry and independently require 3/4.
  // Never merge the receipt arrays: a pooled 6-of-8 count is not this protocol.
  const fixed = verifyWitnessReceiptQuorum({
    receipts: fixedReceipts,
    authoritySet: fixedAuthoritySet,
    expected: expectedForSet(expected, fixedAuthoritySet.version),
  });
  const network = verifyWitnessReceiptQuorum({
    receipts: networkReceipts,
    authoritySet: networkAuthoritySet,
    expected: expectedForSet(expected, networkAuthoritySet.version),
  });

  const allIds = [...fixed.authorityIds, ...network.authorityIds];
  if (new Set(allIds).size !== allIds.length) fail("WITNESS_DUAL_QUORUM_SIGNER_OVERLAP");

  return Object.freeze({
    protocol: "SNN-WITNESS-DUAL-QUORUM-4-3-4-3-v1",
    fixedAuthoritySetVersion: fixed.authoritySetVersion,
    networkAuthoritySetVersion: network.authoritySetVersion,
    fixedAuthorityIds: fixed.authorityIds,
    networkAuthorityIds: network.authorityIds,
    fixedMatchingReceipts: fixed.matchingReceipts,
    networkMatchingReceipts: network.matchingReceipts,
    fixedThreshold: 3,
    networkThreshold: 3,
    totalMatchingReceipts: fixed.matchingReceipts + network.matchingReceipts,
  });
}
