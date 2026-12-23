# Witness state verifier — 28-case adversarial hardening batch

**Status:** isolated engineering branch; no production activation.  
**Base:** current `main` at `e342c2a1286a7b3428851314a4c28463c9940bf5`.  
**Scope:** harden the existing v1 signed state verifier and add a focused adversarial regression suite.  
**Non-goals:** no consensus, Genesis, Testnet, Mainnet, signer-key, authority membership, or reward-policy changes.

## Implemented changes

1. The verifier now requires an exact expected-request schema. Unknown or missing expectation fields fail closed.
2. Authority public-key parsing errors are normalized to `WITNESS_AUTHORITY_SET_INVALID` rather than leaking raw crypto-library exceptions.
3. Quorum verification rejects high-water sequence entries for identities outside the pinned authority set.
4. Added 28 named adversarial test cases in `tests/witness-authority-state-adversarial.test.js`, plus focused guard tests for exact expected-request keys and unrecognized sequence-store identities.

## The 28 adversarial cases

| # | Case | Expected behavior |
|---:|---|---|
| 1 | Missing authority set | Reject |
| 2 | Unknown authority-set field | Reject |
| 3 | Zero set version | Reject |
| 4 | Fractional set version | Reject |
| 5 | Three members in v1 set | Reject |
| 6 | Five members in v1 set | Reject |
| 7 | Duplicate authority ID | Reject |
| 8 | Duplicate key ID | Reject |
| 9 | Duplicate public key | Reject |
| 10 | Malformed authority ID | Reject |
| 11 | Malformed key ID | Reject |
| 12 | Revoked member in pinned v1 set | Reject |
| 13 | Unknown authority-entry field | Reject |
| 14 | Valid but unauthorized signing key | Reject signature |
| 15 | Extra signed payload field | Reject |
| 16 | Missing signed payload field | Reject |
| 17 | Malformed challenge | Reject |
| 18 | Unknown consensus operation type | Reject |
| 19 | Negative consensus height | Reject |
| 20 | Fractional consensus round | Reject |
| 21 | Unsafe generation integer | Reject |
| 22 | Non-canonical journal digest | Reject |
| 23 | Zero fencing epoch | Reject |
| 24 | Unknown signer status | Reject |
| 25 | Unknown operation phase | Reject |
| 26 | Result digest on a non-result phase | Reject |
| 27 | Zero statement sequence | Reject |
| 28 | Oversized audit checkpoint | Reject |

The additional quorum test rejects a sequence high-water map containing an identity that is not in the pinned authority set.

## Important architecture limitation retained

The existing v1 protocol still has a pinned set of exactly four authorities and a 3-of-4 quorum. This patch deliberately does not alter that public protocol. Dynamic authority counts, multiple parallel groups, group-specific thresholds, anonymous/rotating authority identities, and verifiable randomized committee selection require a versioned protocol design, key-membership transition rules, and fault-model review. They must not be enabled by merely changing the array length or quorum constant.

## What this batch does not prove

- It does not prove four independent authority operators or independent infrastructure.
- It does not provide distributed BFT consensus, rollback-resistant storage, or HSM-backed key fencing.
- It does not connect the preflight coordinator to the production signer invocation/release path.
- It does not demonstrate Android, desktop, or server deployment interoperability.
- It does not constitute a production security audit.

## Acceptance gate

Run the exact-head full test suite, hybrid-crypto verification, live PostgreSQL integration, Semgrep, CodeQL, and OSV scans. Any failing or skipped security-critical check keeps this branch unapproved. Do not merge or activate signing based solely on these unit tests.
