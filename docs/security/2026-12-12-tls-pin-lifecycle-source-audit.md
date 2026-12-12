# TLS pin lifecycle source audit — 2026-12-12

**Status:** source-level finding and implementation gate. This document does not change trust configuration, rotate a certificate, revoke a peer, or authorize production use.

## Reviewed source

- `node/tls.js` at PR #185 head `1b1d0c3ebc6a5b68bb067aafe08d4c1a2dd32dbf`
- `node/node.js` at the same head
- `node/peerbook.js` and `tests/connect.test.js`

## Controls that are implemented

1. Peer transport is restricted to TLS 1.3 (`TLS_VERSION_OPTIONS`).
2. Outbound peer connections explicitly parse the presented X.509 certificate and check its validity interval.
3. Outbound SPKI pin verification happens on `secureConnect` before `req.end()`; a mismatch destroys the request before application request bytes are sent.
4. Inbound mutual-TLS authorization checks that a client certificate is present, currently valid, and has an SPKI fingerprint in the configured pin set.
5. Peer identity challenge-response is checked against the operator trust record. For structured trust records, both node public key and the TLS fingerprint must match the same node ID.
6. Peer admission is separately bounded and rejects duplicate active node identities and duplicate active URLs.
7. Tests cover TLS 1.2 rejection, missing/untrusted identities, wrong identity-to-certificate pairing, invalid response encoding, oversized responses, and incomplete response frames.

## Concrete lifecycle gap

The current trust model is pin-based and static at node construction:

- `ChainNode` builds `this.pins` from Genesis validator fingerprints and the configured `trustedNodes` entries.
- `connectPeer` checks the TLS fingerprint against the trust record, but there is no dedicated authenticated certificate-rotation protocol or pin-set epoch.
- There is no implemented revocation feed, signed revocation statement, CRL/OCSP validation path, or emergency compromise procedure that all running nodes consume consistently.
- Mutating a trust record does not itself define an atomic, auditable pin transition across all nodes. A stale process may retain an old pin; an ad-hoc new pin may create inconsistent trust views.
- `createTlsIdentity` currently generates self-signed certificates with a long validity period. Validity dates alone cannot revoke a still-valid compromised key.

Therefore, TLS 1.3, mTLS, validity checks, and SPKI pinning are useful controls, but they do not constitute a complete certificate lifecycle. Do not describe certificate revocation or rotation as implemented.

## Required safe lifecycle before production

A future implementation must specify and test:

1. **Versioned pin set:** chain ID, monotonically increasing trust epoch, canonical encoding, effective height/time, and a signature threshold rooted in an independently provisioned trust anchor.
2. **Overlap window:** old and new pins accepted only for a bounded, explicitly authorized transition; no implicit trust-on-first-use and no arbitrary operator-side pin insertion.
3. **Revocation:** signed, monotonic revocation records bound to node identity, certificate SPKI, reason, and effective epoch; revocation must override any overlap window.
4. **Rollback resistance:** persisted trust epoch must be checked against an independent freshness source or authenticated chain state; restoring an old local config must not resurrect a revoked pin.
5. **Atomic application:** validate the complete new trust set before publishing it; reject duplicate node IDs, duplicate keys where prohibited, malformed fingerprints, epoch rollback, skipped transitions, and ambiguous partial updates.
6. **Fail-closed behavior:** if trust-set freshness or transition proof is unavailable, do not admit new peers. Existing connections need a defined, bounded policy; they must not silently bypass revocation.
7. **Key compromise runbook:** isolate the identity, revoke the old SPKI, provision a new key through an authenticated ceremony, verify the transition independently, and record evidence.
8. **Compatibility and recovery:** tests for mixed versions, node restart, stale config, partition during rotation, lost update response, revoked peer reconnect, and restore from old backup.

## Acceptance tests

- Valid sequential pin-set epoch transition succeeds; stale, skipped, duplicate, wrong-chain, and wrong-threshold transitions fail.
- A revoked certificate is rejected even if it remains inside its X.509 validity interval and appears in a previous pin set.
- An old configuration restored after revocation cannot re-admit the old key.
- Rotation during a network partition does not permit divergent trust decisions beyond the explicitly approved overlap.
- Loss of the trust-update response is resolved by authenticated read-back; no blind second transition is applied.
- A wrong node identity paired with a valid pin remains rejected.
- The test suite proves no request bytes are sent before the required outbound certificate and trust checks.

## Release decision

This is a production blocker, not a reason to weaken current pin checks. Keep current TLS pinning fail-closed. Do not add an unversioned mutable pin API as a shortcut. Certificate lifecycle implementation requires an explicit trust-root and transition-authority decision, followed by independent security review.
