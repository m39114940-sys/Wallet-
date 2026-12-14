// Role-constrained verification for the permissionless community Witness seat.
// Standalone primitive: it does not change the existing quorum path.
// communityAuthorityId must come from the consensus-committed authority-set policy.
import { verifyWitnessReceiptQuorum } from "./witness-authority-receipts.js";
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
function fail(code) { const error = new Error(code); error.code = code; throw error; }

export function verifyCommunityWitnessReceiptQuorum({ receipts, authoritySet, expected, communityAuthorityId }) {
  if (typeof communityAuthorityId !== "string" || !ID.test(communityAuthorityId)) {
    fail("WITNESS_COMMUNITY_AUTHORITY_ID_INVALID");
  }
  if (!authoritySet || !Array.isArray(authoritySet.authorities) ||
      !authoritySet.authorities.some((authority) => authority?.authorityId === communityAuthorityId)) {
    fail("WITNESS_COMMUNITY_AUTHORITY_NOT_IN_SET");
  }
  // Verify every supplied receipt. Never discard an invalid/conflicting fourth receipt.
  const verified = verifyWitnessReceiptQuorum({ receipts, authoritySet, expected });
  if (!verified.authorityIds.includes(communityAuthorityId)) {
    fail("WITNESS_COMMUNITY_AUTHORITY_REQUIRED");
  }
  if (verified.matchingReceipts < 3 ||
      verified.authorityIds.filter((id) => id !== communityAuthorityId).length < 2) {
    fail("WITNESS_COMMUNITY_ROLE_QUORUM_NOT_REACHED");
  }
  return Object.freeze({
    ...verified,
    authorityIds: Object.freeze(verified.authorityIds.slice()),
    communityAuthorityId,
    communityAuthorityRequired: true,
  });
}
