// Lease helpers for P2P mining. Active/expired checks, renewal decisions.
// Wraps the durable lease store without granting validator authority.

export const DEFAULT_RENEWAL_LEAD_MS = 5_000;
export const DEFAULT_LEASE_TTL_MS = 30_000;

export function isLeaseActive(lease, now = Date.now()) {
  if (!lease || typeof lease !== "object") return false;
  if (typeof lease.expiresAt !== "number") return false;
  return lease.expiresAt > now && (lease.status === "active" || lease.status === "accepted");
}

export function leaseTimeRemaining(lease, now = Date.now()) {
  if (!isLeaseActive(lease, now)) return 0;
  return Math.max(0, lease.expiresAt - now);
}

export function shouldRenew(lease, now = Date.now(), leadMs = DEFAULT_RENEWAL_LEAD_MS) {
  if (!isLeaseActive(lease, now)) return false;
  return leaseTimeRemaining(lease, now) <= leadMs;
}

export function renewalRequestId(originalRequestId, attempt) {
  if (typeof originalRequestId !== "string" || originalRequestId.length === 0) throw new TypeError("MINING_LEASE_REQUEST_ID_INVALID");
  if (!Number.isSafeInteger(attempt) || attempt < 1) throw new TypeError("MINING_LEASE_ATTEMPT_INVALID");
  return `${originalRequestId}:renew:${attempt}`;
}

export function validateRenewal({ lease, now, newExpiresAt }) {
  if (!isLeaseActive(lease, now)) throw new Error("MINING_LEASE_EXPIRED");
  if (typeof newExpiresAt !== "number" || !Number.isSafeInteger(newExpiresAt) || newExpiresAt <= now) {
    throw new Error("MINING_LEASE_EXPIRY_INVALID");
  }
  if (newExpiresAt <= lease.expiresAt) throw new Error("MINING_LEASE_NO_EXTENSION");
  return true;
}