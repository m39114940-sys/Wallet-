# Witness per-operation committee derivation: implementation boundary

**Status:** deterministic selector, dual-phase receipt-verifier, and chained drand BLS proof-verifier primitives added; signer-runtime integration and production activation are NOT implemented.

## What the code now does

`node/witness-network-committee.js` implements the deterministic part of the approved network-selected committee flow:

1. Validates the exact v1 registry-snapshot and operation-context schemas.
2. Rejects duplicate authority IDs, key IDs, and public keys, inactive/expired entries, and non-canonical registry ordering.
3. Recomputes the canonical registry snapshot digest and requires the operation context to bind that digest and version.
4. Requires caller-supplied verifiers to accept both the finalized registry snapshot and the distributed-beacon proof. Missing, false, or throwing verifiers fail closed.
5. Computes the published domain-separated score for every eligible authority and deterministically selects the four lowest scores.
6. Rejects any selected member that overlaps the fixed four-authority group by authority ID, key ID, or public key.
7. Returns a certificate binding the operation ID, request digest, registry version/digest, beacon ID/round/output/proof digest, selected IDs, and 4/3 profile, plus a normalized `networkAuthoritySet` compatible with the existing signed-receipt verifier.

The selector tests exercise the published ranking vector, proof rejection, stale snapshot rejection, duplicate membership, cross-group overlap, operation-context binding, and stable committee membership across INTENT and SIGNATURE_RESULT phases. The same network committee is now derived for both phases so a phase transition cannot silently rotate the network quorum. `node/witness-drand-beacon-verifier.js` now verifies the `pedersen-bls-chained` BLS12-381/G2 signature chain against a pinned public key, requires a contiguous proof from a finalized SmartNode beacon anchor, checks the consensus-assigned round, and derives randomness as SHA-256 of the final signature. It fails closed on missing, stale, malformed, substituted, or gapped proofs; it never selects a replacement round.

## What this does NOT do

- It does not operate its own distributed randomness beacon. The current verifier consumes a pinned external drand chain; production must select and governance-pin the chain hash, public key, scheme, and consensus round mapping. A drand outage or withheld round halts committee selection; the protocol must not reroll. The verifier's anchor and expected-round callbacks must read finalized SmartNode consensus state, not user input or a mutable external API.
- It does not establish that the supplied beacon verifier is cryptographically sound or that the beacon resists bias, selective withholding, or rerolling.
- It does not authenticate the finalized registry against SmartNode consensus state; that is the responsibility of the injected finalized-snapshot verifier.
- It does not provide Sybil-resistant admission or prove real-world operator independence. The four-PostgreSQL-container CI harness exercises separate database instances, but all containers run under one GitHub Actions runner; this is not evidence of four independent operators, cloud accounts, hosts, networks, KMS/HSMs, or backup administrators.
- `node/witness-dual-phase-authorization.js` verifies fixed 3/4 AND network 3/4 receipt sets independently for either INTENT or SIGNATURE_RESULT, bound to the same operation ID, request digest, and fencing epoch. It rejects pooled 6-of-8 and cross-group overlap. This is a verifier primitive only; it does not collect receipts or integrate the selected committee into the existing Witness INTENT/RESULT coordinators or signer runtime.
- It does not change the fixed 4/3 Witness modules, activate 7/5, or authorize any signing.
- The isolated v2 key-invocation gate now requires the explicit fenced/idempotent provider API, resolves a lost response only by querying the same operation ID, and refuses to retry on NOT_FOUND/unknown results or stale fence metadata. Unit tests cover lost-response recovery and stale/invalid provider results. This remains an interface contract and test harness; it does not prove a deployed KMS/HSM enforces idempotency or fencing.
- It does not establish rollback-resistant storage, a production anti-rollback anchor, or leader/key fencing at a deployed key service.

The current implementation uses a pinned drand `pedersen-bls-chained` chain as the distributed beacon source; this is not an internally operated SmartNode beacon. The existing RFC 9381 ECVRF code is not a threshold/distributed beacon and must not be treated as one. Production still needs governance approval of the exact drand chain parameters, independent cross-implementation vectors, operational monitoring, outage/withholding policy, immutable beacon-round assignment, and a finalized-consensus adapter for anchors and expected rounds.

## Required next integration gates

1. Select and independently review the distributed beacon protocol and its fault/availability assumptions.
2. Implement the production proof verifier and finalized-registry adapter; no test stub may be configured in signer deployments.
3. Generalize INTENT and RESULT authorization so both fixed 3/4 and selected network 3/4 quorums are mandatory for the same operation certificate.
4. Derive the operation ID and consensus slot from canonical finalized consensus data, reserve it before exposing beacon output, and prevent operation-ID grinding or alternate IDs for the same consensus tuple. Make the same committee certificate durable before any authority request; exact retries must never reroll or change committees.
5. Wire the complete dual-quorum path into `ValidatorSignerJournal.signOne()` and every signer entry point.
6. Add four independent authority stores, operation-ledger idempotency, production provider-side idempotency/fencing, and crash/rollback/leader-epoch fault injection.
7. Demonstrate four independent operators, accounts, key custody domains, backup domains, and failure domains with deployment evidence.
8. Extend the existing INTENT, key-invocation, RESULT and coordinator gates to carry both authority sets and the exact committee certificate; verify both phase quorums before/after key invocation.
9. Migrate `ValidatorSignerJournal.signOne()` and every signer entry point only after the previous gates pass; keep legacy signing interlocked until then.
10. Run a deployment exercise with four separately administered operators on independent hosts/cloud accounts, networks, PostgreSQL clusters, key-custody services, backup/restore paths, and security principals; inject full-host loss, shared-provider outage, collusion, and old-leader recovery.

Until all gates pass, the existing production signer interlock must remain closed.
