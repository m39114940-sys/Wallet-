# Private identities and dynamic validator committees v1

Status: protocol design + deterministic reference primitives. Not wired into consensus or production signing. No validator membership or Genesis change is authorized by this document.

## 1. Privacy model

- Never publish legal identity, operator contact details, host address, raw validator key, or a stable account name as a validator display identity.
- Use an epoch-scoped pseudonymous member tag in committee assignment and public logs.
- Keep the validator signing key separate from node transport identity, wallet keys, Witness authority keys, and operator administration keys.
- Store private key material in an HSM/secure element where available; otherwise use encrypted key files with strict file permissions, process isolation, passphrase handling and no key export.
- Publish only the minimum proof needed to verify membership, signatures, committee assignment, and penalties.
- A rotating pseudonym alone does NOT prove one-human/one-validator. A future privacy-preserving enrollment credential / nullifier protocol is required to prevent an operator creating many identities. Avoid central identity registries.
- Do not use an unreviewed ZK scheme or claim that the current code hides network metadata. IP addresses, traffic timing and public-key reuse can still correlate nodes.

## 2. Dynamic groups

- Validators are deterministically partitioned into groups per chain, committee purpose and epoch from a verified unpredictable randomness output (VRF or agreed beacon). Chain ID and purpose are domain-separated in assignment, group IDs and operation routing to prevent cross-chain/cross-purpose replay.
- The caller must verify the VRF/beacon proof before passing its 32-byte seed to the reference module. The module does not verify proofs.
- The number of groups grows with the eligible population. Initial group size is 4–7; groups smaller than four are not formed.
- A 4-member group requires 3 approvals. General member threshold is floor(2n/3)+1.
- Membership is reshuffled per epoch; use domain separation for every chain, epoch, committee purpose and operation. Prevent last-look manipulation by committing the candidate set before randomness is revealed.
- Group labels A/B/C/... are display labels only. Security identity is the group ID hash, not the label.

## 3. Parallel processing

- A request is routed to multiple distinct groups using operation-specific randomness and a domain-separated hash.
- Each selected group independently reaches its member threshold.
- Cross-group acceptance requires a strict majority of selected groups. Start with two groups (both must approve); test three-group routing before enabling it.
- Groups may process unrelated requests concurrently. Do not promise end-to-end microsecond finality: cryptographic verification can be microseconds locally, but network round trips, durable storage and quorum agreement dominate distributed latency.
- Every vote binds chain ID, epoch, operation ID, request digest, group ID, member pseudonym, and protocol version.
- Duplicate, conflicting or late votes are idempotently rejected; operation IDs and anti-replay state must be durable.

## 4. Reputation and penalties

Maintain separate scores:
1. personal reliability score;
2. group reliability score;
3. stake / economic bond;
4. identity uniqueness credential status;
5. availability and performance score.

A group-level fault with independently verified evidence reduces the group's score and causes a small, capped reputation reduction for every member of that group. This is a shared-risk signal, not proof that every member is malicious.

Personal stake slashing is allowed only for attributable cryptographic misconduct (e.g. conflicting signed votes for the same consensus tuple, or a signed invalid protocol action), after evidence verification, appeal window, and deterministic governance rules. Mere membership in a failing group must never automatically confiscate stake. Repeated group failures can lower future assignment priority or temporarily suspend group eligibility, with an appeal and recovery path.

Do not allow a malicious minority to frame a group: penalties require independently verifiable evidence, signed receipts, bounded challenge windows, and no self-authenticated accusation. Group penalties must be capped per epoch and resistant to duplicate evidence.

## 5. Anti-Sybil and collusion controls

- Random selection is not Sybil resistance by itself.
- Use stake/lockup or privacy-preserving unique enrollment credentials with one nullifier per epoch; never treat IP address, device fingerprint, or self-declared name as uniqueness proof.
- Randomize groups after candidate-set commitment; enforce diversity constraints where independently verifiable (operator/fault-domain attestations) without exposing private identities.
- Cap per-operator influence only when operator linkage is proven through privacy-preserving credentials; otherwise state the limitation.
- Rotate committee membership and authority sets through a deterministic, publicly verifiable transition with a delay, overlap window, and emergency rollback protections.
- Keep Witness authorities separate from validator committees. Do not silently replace the existing 3-of-4 Witness protocol with these committees.

## 6. Reference code scope

`node/validator-committees.js` provides chain- and purpose-bound deterministic pseudonymous partitioning, operation-specific multi-group routing and bounded reputation penalties after evidence has already been verified. It does not verify VRF proofs, membership proofs, signatures, evidence, stake, HSM custody, or network messages. It must not be used as a production consensus authorization gate until those integrations and adversarial tests exist.
