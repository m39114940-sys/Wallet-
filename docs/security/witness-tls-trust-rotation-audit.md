# Witness TLS trust and rotation audit

Status: release-blocking operational trust finding (2026-12-12)

## Verified source facts

The remote Witness client currently accepts one `serverFingerprint` string and constructs a one-element in-memory pin set. The shared pinned HTTPS transport checks the peer certificate SPKI fingerprint and its validity interval before sending request bytes. The Witness HTTPS server requires TLS 1.3, requests a client certificate, validates it against configured CA trust anchors, and maps the authenticated peer certificate fingerprint to an authorized identity.

These are useful channel protections. They do not define a safe operational trust-anchor lifecycle.

## Gaps

1. **No authenticated pin-set epoch.** The client configuration has one static pin; there is no signed, monotonic trust-bundle version that prevents rollback to an older compromised pin set.
2. **No authenticated overlap/rotation protocol.** There is no source-level protocol to distribute a next pin, prove its authorization under the current trust root, activate an overlap window, and retire the old pin.
3. **No revocation/freshness feed.** The reviewed client has no independently authenticated, monotonic revocation update for a compromised Witness endpoint key.
4. **mTLS client authorization is configured as a static fingerprint map.** The HTTPS transport verifies the client certificate chain against configured CA anchors and the service authorizes the resulting certificate SPKI fingerprint. No automated client-certificate rotation or emergency revocation workflow is implemented in these files.
5. **Certificate validity is not equivalent to key revocation.** Checking notBefore/notAfter prevents use outside the certificate validity interval, but does not by itself provide timely compromise response or trust-bundle rollback resistance.

## Required design

- Version trust bundles with a strictly increasing epoch and canonical signed contents.
- Pin the trust-bundle signing root independently of the endpoint key being rotated.
- Require signatures from the currently trusted authority (or an explicitly governed threshold) to authorize additions, removals, and emergency revocations.
- Enforce monotonic epoch storage in a rollback-resistant location; reject lower epochs and ambiguous updates.
- Support a bounded overlap period for planned rotation, with explicit activation and retirement epochs.
- Define emergency compromise procedure, offline recovery, audit evidence, and operator approval.
- Test old-pin rollback, unauthorized additions, stale/replayed bundles, revoked active pins, partial rollout, clock skew, and loss of connectivity.

## Release gate

Until an authenticated trust-bundle lifecycle and tested emergency revocation procedure exist, Witness endpoint pinning is a static bootstrap control, not a complete key lifecycle. Do not claim production-grade Witness trust rotation or activate production signing based only on the current TLS pin check.
