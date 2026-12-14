import test from "node:test";
import assert from "node:assert/strict";
import {
  evaluateCommunityAuthoritySuccession,
  CommunitySuccessionError,
} from "../node/community-authority-succession-reference.js";

const base = {
  activeAuthority: {
    authorityId: "community-primary",
    epoch: 10,
    authoritySetVersion: 4,
  },
  standbyAuthority: {
    authorityId: "community-standby-1",
    electedForEpoch: 10,
    rank: 1,
    keyPossessionVerified: true,
    durableRecoveryVerified: true,
  },
  transition: {
    currentEpoch: 11,
    targetEpoch: 11,
    activationBoundaryReached: true,
    failureReason: "UNAVAILABLE",
    failureEvidenceFinalized: true,
    transitionCertificateFinalized: true,
    nextAuthoritySetVersion: 5,
  },
  operation: {
    unresolvedCount: 0,
    authoritySetVersion: 4,
  },
};

test("activates the pre-elected first standby only at the next finalized epoch boundary", () => {
  const result = evaluateCommunityAuthoritySuccession(base);
  assert.equal(result.status, "SUCCESSION_ACTIVATED");
  assert.equal(result.activeAuthority.authorityId, "community-standby-1");
  assert.equal(result.retiredAuthority.authorityId, "community-primary");
  assert.equal(result.retiredAuthority.state, "READ_ONLY_AUDIT");
  assert.equal(result.authoritySetVersion, 5);
  assert.equal(result.activationEpoch, 11);
});

test("does not replace an active community authority without a finalized failure", () => {
  const result = evaluateCommunityAuthoritySuccession({
    ...base,
    transition: {
      ...base.transition,
      failureReason: "NONE",
      failureEvidenceFinalized: false,
      transitionCertificateFinalized: false,
    },
  });
  assert.equal(result.status, "ACTIVE_UNCHANGED");
  assert.equal(result.activeAuthorityId, "community-primary");
});

test("a timeout or unfinalized failure cannot authorize succession", () => {
  const result = evaluateCommunityAuthoritySuccession({
    ...base,
    transition: {
      ...base.transition,
      failureEvidenceFinalized: false,
    },
  });
  assert.equal(result.status, "SUCCESSION_PENDING");
  assert.ok(result.reasons.includes("FINALIZED_FAILURE_EVIDENCE_REQUIRED"));
});

test("an in-flight operation remains bound to the old authority set", () => {
  const result = evaluateCommunityAuthoritySuccession({
    ...base,
    operation: {
      unresolvedCount: 1,
      authoritySetVersion: 4,
    },
  });
  assert.equal(result.status, "SUCCESSION_BLOCKED_IN_FLIGHT");
  assert.equal(result.authoritySetVersion, 4);
  assert.equal(result.activeAuthorityId, "community-primary");
});

test("a standby cannot activate before the epoch boundary", () => {
  const result = evaluateCommunityAuthoritySuccession({
    ...base,
    transition: {
      ...base.transition,
      currentEpoch: 10,
      activationBoundaryReached: false,
    },
  });
  assert.equal(result.status, "SUCCESSION_PENDING");
  assert.ok(result.reasons.includes("NEXT_EPOCH_BOUNDARY_NOT_REACHED"));
});

test("does not skip the first elected standby if it is not ready", () => {
  const result = evaluateCommunityAuthoritySuccession({
    ...base,
    standbyAuthority: {
      ...base.standbyAuthority,
      rank: 2,
    },
  });
  assert.equal(result.status, "SUCCESSION_PENDING");
  assert.ok(result.reasons.includes("FIRST_ELECTED_STANDBY_REQUIRED"));
});

test("requires standby key possession and durable recovery evidence", () => {
  const result = evaluateCommunityAuthoritySuccession({
    ...base,
    standbyAuthority: {
      ...base.standbyAuthority,
      keyPossessionVerified: false,
      durableRecoveryVerified: false,
    },
  });
  assert.equal(result.status, "SUCCESSION_PENDING");
  assert.ok(result.reasons.includes("STANDBY_KEY_POSSESSION_PROOF_REQUIRED"));
  assert.ok(result.reasons.includes("STANDBY_DURABLE_RECOVERY_PROOF_REQUIRED"));
});

test("requires a finalized transition certificate and a new authority-set version", () => {
  const pending = evaluateCommunityAuthoritySuccession({
    ...base,
    transition: {
      ...base.transition,
      transitionCertificateFinalized: false,
    },
  });
  assert.equal(pending.status, "SUCCESSION_PENDING");
  assert.ok(pending.reasons.includes("FINALIZED_TRANSITION_CERTIFICATE_REQUIRED"));

  assert.throws(() => evaluateCommunityAuthoritySuccession({
    ...base,
    transition: {
      ...base.transition,
      nextAuthoritySetVersion: 4,
    },
  }), (error) => error instanceof CommunitySuccessionError &&
    error.code === "COMMUNITY_SUCCESSION_EPOCH_OR_VERSION_BINDING_INVALID");
});

test("rejects operations from a different authority-set version", () => {
  assert.throws(() => evaluateCommunityAuthoritySuccession({
    ...base,
    operation: {
      unresolvedCount: 0,
      authoritySetVersion: 3,
    },
  }), /COMMUNITY_SUCCESSION_OPERATION_SET_MISMATCH/);
});

test("rejects malformed, hidden, symbol, and accessor input properties", () => {
  const hidden = { ...base.activeAuthority };
  Object.defineProperty(hidden, "unreviewed", { value: true, enumerable: false });
  assert.throws(() => evaluateCommunityAuthoritySuccession({
    ...base,
    activeAuthority: hidden,
  }), /COMMUNITY_SUCCESSION_ACTIVE_AUTHORITY_INVALID/);

  const withSymbol = { ...base.standbyAuthority, [Symbol("extra")]: true };
  assert.throws(() => evaluateCommunityAuthoritySuccession({
    ...base,
    standbyAuthority: withSymbol,
  }), /COMMUNITY_SUCCESSION_STANDBY_INVALID/);

  let getterCalls = 0;
  const accessor = { ...base.operation };
  Object.defineProperty(accessor, "unresolvedCount", {
    enumerable: true,
    get() {
      getterCalls += 1;
      return 0;
    },
  });
  assert.throws(() => evaluateCommunityAuthoritySuccession({
    ...base,
    operation: accessor,
  }), /COMMUNITY_SUCCESSION_OPERATION_INVALID/);
  assert.equal(getterCalls, 0);
});

test("rejects invalid authority identity, epoch, and failure reason", () => {
  assert.throws(() => evaluateCommunityAuthoritySuccession({
    ...base,
    standbyAuthority: {
      ...base.standbyAuthority,
      authorityId: "community-primary",
    },
  }), /COMMUNITY_SUCCESSION_STANDBY_INVALID/);

  assert.throws(() => evaluateCommunityAuthoritySuccession({
    ...base,
    transition: {
      ...base.transition,
      failureReason: "TIMEOUT_ONLY",
    },
  }), /COMMUNITY_SUCCESSION_TRANSITION_INVALID/);

  assert.throws(() => evaluateCommunityAuthoritySuccession({
    ...base,
    activeAuthority: {
      ...base.activeAuthority,
      epoch: Number.MAX_SAFE_INTEGER,
    },
  }), /COMMUNITY_SUCCESSION_EPOCH_OR_VERSION_BINDING_INVALID/);
});


test("blocks succession when any unresolved operation remains under the old authority set", () => {
  const result = evaluateCommunityAuthoritySuccession({
    ...base,
    operation: {
      unresolvedCount: 7,
      authoritySetVersion: 4,
    },
  });
  assert.equal(result.status, "SUCCESSION_BLOCKED_IN_FLIGHT");
  assert.equal(result.authoritySetVersion, 4);
});
