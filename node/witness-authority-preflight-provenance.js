// In-process capability marking for state quorums verified by the preflight coordinator.
// A caller-created object with matching fields is not proof of authority signatures.
const verifiedPreflightQuorums = new WeakSet();

export function markVerifiedWitnessPreflightQuorum(quorum) {
  if (!quorum || typeof quorum !== "object" || Object.isFrozen(quorum) !== true) {
    throw new TypeError("verified preflight quorum must be an immutable object");
  }
  verifiedPreflightQuorums.add(quorum);
  return quorum;
}

export function isVerifiedWitnessPreflightQuorum(quorum) {
  return Boolean(quorum && typeof quorum === "object" && verifiedPreflightQuorums.has(quorum));
}
