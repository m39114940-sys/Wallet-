# New Validator Enrollment and Key Epoch Contract

**Status:** design-only contract; not production implementation  
**Parent baseline:** PR #137, commit `1a4f5719e32b1d5ac12b529a4095f31550ec0aa0`  
**Scope:** newly enrolled validator identities after a separately approved activation boundary  
**Priority:** protect user funds; fail closed when identity, key, epoch, or freshness evidence is ambiguous

## 1. Executive decision

The first rollout is limited to **new validator identities**. Validators already present before the activation boundary remain on the legacy path and are not silently migrated, re-keyed, or assigned an empty anti-rollback journal by this contract.

This document defines enrollment and key-epoch requirements. It does not choose an activation height, modify validator membership, change consensus messages, activate ML-DSA in consensus, select a witness quorum, or authorize production key operations.

## 2. Non-goals and prohibited changes

This contract MUST NOT, by itself:

- change `main`, Genesis, Testnet, Mainnet, validator membership, consensus wire formats, block hashes, proposal-signature domains, economics, or runtime signing behavior;
- treat proof-of-possession as authorization to join the validator set;
- claim that a hybrid Ed25519 + ML-DSA helper means consensus is post-quantum protected;
- migrate existing validators or infer that their historical signing slots were unused;
- permit signing when the registry, epoch, key proof, membership authorization, or external freshness state is unavailable or inconsistent.

## 3. Identity model

A validator identity is scoped to a specific chain/network domain and is distinct from its public keys.

The registry record MUST bind, at minimum:

- protocol/registry schema version;
- immutable chain ID and network domain;
- validator identity;
- enrollment generation or unique enrollment nonce;
- current registry status;
- current key epoch;
- cryptographic suite identifier and exact public-key encodings;
- proof-of-possession results for every required key;
- membership authorization reference;
- activation/retirement metadata and authenticated audit references.

A public key MUST NOT itself be used as the validator identity. Replacing a key must not create a way to impersonate a different validator or reset anti-equivocation history.

## 4. Enrollment state machine

Allowed states:

- `PENDING_PROOF`: request received; no signing authority.
- `PENDING_MEMBERSHIP`: all required key proofs passed; membership authorization is still pending.
- `ACTIVE`: membership and all activation gates passed.
- `SUSPENDED`: temporarily not permitted to sign.
- `QUARANTINED`: evidence conflict, rollback suspicion, corruption, or unknown signing outcome; no signing.
- `RETIRED`: permanently inactive under the registry policy; identity and historical records remain reserved.

Transitions:

1. New request -> `PENDING_PROOF`.
2. Validate chain/network domain, schema, key encodings, uniqueness, and proof-of-possession.
3. If all proofs pass -> `PENDING_MEMBERSHIP`; otherwise reject or quarantine.
4. Independently authorize validator membership under the chain's approved membership rules.
5. Verify the activation boundary, durable journal readiness, external freshness evidence, and signer-gate readiness.
6. Only then -> `ACTIVE`.
7. Any conflict, stale witness, missing journal, storage failure, or unresolved signing outcome -> `QUARANTINED` or `SUSPENDED`, never implicit activation.

Proof-of-possession proves control of a private key; it does not prove that the owner is eligible to validate, trustworthy, or authorized by consensus.

## 5. Key Epoch invariants

For each validator identity, key epochs are strictly increasing positive integers.

- Initial enrollment begins at epoch 1 only for an identity that has never been activated.
- An epoch value can never decrease, be reused, or be reset by deleting local state.
- Each epoch binds the complete key set, suite/version, chain domain, validator identity, and effective registry transition.
- A key rotation creates exactly the next epoch; it never edits an existing epoch in place.
- A retired key remains in the authenticated history and cannot be reintroduced as a new epoch merely by changing metadata.
- An epoch transition requires proof-of-possession for every new key and an authenticated authorization linking old and new epochs.
- Rotation is blocked while any signing request for the current epoch has an unknown outcome or unresolved reservation.
- No signing is allowed with an epoch lower than the independently confirmed current epoch.

The source of monotonic freshness MUST be independent of the validator's restorable disk image. A local counter or local journal alone is insufficient against coordinated restoration of chain data and journal data.

## 6. Proof-of-possession requirements

Each required public key must have a fresh proof over a canonical, domain-separated enrollment challenge.

The challenge MUST bind:

- protocol and enrollment schema versions;
- chain ID and network identifier;
- validator identity and enrollment nonce;
- intended operation (`ENROLL` or `ROTATE`);
- proposed key epoch;
- cryptographic suite and key fingerprint;
- expiry or freshness context supplied by the approved enrollment authority.

The verifier MUST reject wrong-domain, wrong-chain, wrong-identity, wrong-operation, wrong-epoch, expired, malformed, duplicate, or mismatched-key proofs.

For a hybrid key set, each algorithm's proof must be independently verified and bound to the same enrollment challenge. Passing one proof cannot compensate for failure of another. The exact algorithms, encodings, challenge serialization, and verifier implementation require a separately reviewed versioned schema and cross-language golden vectors.

## 7. Activation gates

A new identity may enter `ACTIVE` only when all of the following are true:

1. The chain/network activation policy explicitly enables this enrollment contract.
2. The identity is genuinely new under the authenticated registry history.
3. All required key proofs pass.
4. Membership authorization passes independently.
5. The registry update and initial epoch are durably committed before activation is acknowledged.
6. An independently operated freshness mechanism confirms the latest registry/epoch state.
7. The signer gate confirms the identity, epoch, key fingerprints, and proposal-intent journal are consistent.
8. The configured validator-set transition is valid under the existing consensus rules.

The activation boundary, external witness design, quorum parameters, receipt format, and validator-set transition mechanism remain undecided and MUST NOT be guessed by implementation.

## 8. Signing authorization

Before any private-key operation, the signer gate must verify:

- validator status is `ACTIVE`;
- request chain/network matches the registry;
- request validator identity matches the signer identity;
- request key epoch equals the independently confirmed current epoch;
- requested suite and key fingerprints match the active registry record;
- proof-of-possession and membership authorization are recorded and valid;
- durable proposal intent is reserved for the exact request;
- external freshness evidence is current and authenticated;
- no conflicting or unknown-outcome request occupies the same signing slot.

Any missing, stale, contradictory, or unverifiable condition MUST block the private-key operation. A retry is permitted only for the exact previously reserved canonical request.

## 9. Legacy-validator isolation

Validators existing before the approved activation boundary are classified as legacy for this rollout.

- They are not automatically assigned epoch 1.
- They are not considered new merely because a key changes or local state is reset.
- They are not allowed to enter the new path until a separate, reviewed migration/recovery ceremony is approved.
- Their current consensus behavior is not changed by this document.
- The registry must preserve an explicit legacy/new classification so an operator cannot bypass the boundary by replaying an enrollment request.

The mechanism that establishes the activation boundary and proves the classification is a protocol-level decision requiring independent review.

## 10. Failure and recovery behavior

| Condition | Required behavior |
|---|---|
| Registry unavailable | No new enrollment and no signing |
| Freshness witness unavailable or stale | No activation or signing |
| Conflicting epoch observations | Quarantine identity |
| Journal missing or corrupt | Quarantine; do not recreate as empty |
| Key proof invalid | Reject enrollment/rotation |
| Membership authorization absent | Remain pending; no signing |
| Old key presented for current epoch | Reject and audit |
| Unknown signing outcome | Preserve reservation; block different request in slot |
| Restore detected | Quarantine until authenticated recovery completes |

Recovery must use independently authenticated current registry and epoch evidence. Restoring local files alone cannot clear quarantine.

## 11. Required reference tests

The test-only model and independent vectors must cover:

1. New identity starts at epoch 1; duplicate identity enrollment is rejected.
2. A legacy identity cannot enroll through the new-identity path.
3. Wrong chain, network, identity, operation, nonce, epoch, suite, or key fingerprint invalidates proof-of-possession.
4. Every required hybrid proof must pass independently.
5. A valid proof without membership authorization never activates a validator.
6. Epoch 2 may follow epoch 1 only through an authenticated rotation transition.
7. Epoch decrease, reuse, skip, duplicate transition, and stale registry snapshot are rejected or quarantined.
8. A retired key cannot be reintroduced as a fresh identity or epoch.
9. Rotation is blocked by an unknown signing outcome.
10. A stale/missing witness, missing journal, storage error, or conflicting registry view prevents signing.
11. A coordinated restore of chain state and local journal cannot roll back the independently confirmed epoch.
12. Exact retries remain idempotent; changed request bytes are rejected.
13. Cross-language implementations produce identical golden vectors and reject the same malformed inputs.
14. Existing legacy consensus fixtures and signing bytes remain unchanged.
15. No test-only reference model is presented as production protection.

## 12. Work sequence and acceptance gates

**Card A — schema and enrollment vectors:** define a strict canonical enrollment/rotation schema, challenge preimage, field bounds, key encodings, and Node/Java golden plus negative vectors. No runtime changes.

**Card B — reference state machine:** implement a test-only model for enrollment states, epoch monotonicity, legacy isolation, and failure behavior. It must not access production keys or consensus.

**Card C — persistence and freshness proof:** separately specify durable registry semantics, external witness/quorum trust assumptions, crash consistency, restore handling, and authenticated receipts. Do not select quorum parameters without threat-model review.

**Card D — isolated signer-gate prototype:** only after A-C are reviewed, prototype the gate against test keys and a fake witness. It must be impossible to invoke production key providers from this prototype.

**Card E — independent security review:** review cryptographic domains, state transitions, rollback resistance, cross-language vectors, failure handling, and compatibility before any testnet activation proposal.

Acceptance requires all relevant adversarial tests, independent review, and proof that the legacy path and current consensus bytes are unchanged. Green CI alone is not sufficient.

## 13. Open decisions (must remain explicit)

- Exact canonical encoding and hash algorithm for enrollment records and challenges.
- Exact key algorithms/parameter sets and public-key encodings for the versioned registry.
- Registry authority and membership authorization mechanism.
- External freshness witness topology, independent trust domains, quorum, and authenticated receipt format.
- Activation boundary and how legacy/new classification is anchored.
- Rotation delay, emergency revocation, and recovery ceremony.
- Validator-set activation semantics under current consensus rules.

No implementation may silently decide these items.
