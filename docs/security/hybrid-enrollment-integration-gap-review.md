# Hybrid Signing and Validator Enrollment — Integration Gap Review

Status: source-based architecture review only. No wire format or activation policy is selected by this document.

## Executive conclusion

SmartNode now has two separate experimental tracks:

1. An isolated hybrid consensus-signature prototype (Ed25519 + ML-DSA-65) with a canonical signing payload, fixed-size signature container, real dual-signature verification, and Java/Bouncy Castle interoperability tests.
2. A separate validator-enrollment TLV prototype with strict Node/Java structural parsing and adversarial differential tests.

They are **not yet interoperable as one validator identity lifecycle**. The enrollment TLV currently accepts only algorithm ID 1 and does not authenticate fingerprints or prove possession. The hybrid verifier requires both public keys and both valid signatures, but relies on an external authorized-key registry. The current runtime signer/consensus path remains Ed25519-only.

This review does not authorize connecting these prototypes. It identifies the exact contract seams that must be resolved first.

## Evidence reviewed

- Hybrid prototype: `node/hybrid-validator-envelope.js`, `node/hybrid-signature-envelope.js`, and `node/hybrid-signature-verifier.js` from the isolated hybrid-signer branch (PR #128).
- Hybrid key authorization proposal: `docs/security/hybrid-validator-key-registry-proposal.md` from PR #128.
- Hybrid signer design: `docs/security/hybrid-validator-signing-design.md` from PR #128.
- Enrollment prototype: `tools/enrollment-envelope-prototype/node/tlv.js` and `tools/enrollment-envelope-prototype/java/src/org/smartnode/enrollment/TlvInterop.java` from the enrollment interoperability branch (PRs #142–#145).
- Runtime boundary: `chain/crypto.js`, `chain/consensus.js`, and `node/consensus-safety.js` on main.

## Compatibility matrix

| Boundary | Hybrid-signing prototype | Enrollment TLV prototype | Integration result |
|---|---|---|---|
| Algorithms | Ed25519 + ML-DSA-65 | Only algorithm ID 1 / encoding version 1 | Incompatible; no approved mapping for algorithm IDs |
| Public-key IDs | SHA-256 of raw public-key bytes in the prototype verifier | Opaque 32-byte fingerprint field; not recomputed | Not bound consistently |
| Key authorization | Explicitly delegated to a future finalized registry | No registry lookup or authorization | Missing |
| Proof of possession | Test signatures prove possession only inside verifier tests; no enrollment PoP flow | No signatures or PoP field | Missing enrollment proof |
| Key epoch | Registry proposal defines key epoch and activation heights | Carries a u64 epoch, but parser has no registry state | Not linked |
| Chain binding | Hybrid payload includes chain ID | Enrollment has chain ID and network ID | Similar fields, but no canonical shared schema/validation contract |
| Freshness/replay | Signer/witness design requires durable slot reservation | Nonce/challenge/freshness fields are opaque | No shared replay lifecycle |
| Consensus signer | Experimental helper only | Not connected | Runtime remains Ed25519-only |

## Concrete blockers

### G1 — Algorithm identifier registry is undefined

The enrollment parser accepts only algorithm ID 1. The hybrid track uses named Ed25519 and ML-DSA-65 slots, but there is no accepted, versioned mapping from TLV algorithm identifiers to those algorithms, key encodings, parameter sets, and signature semantics.

Do not assign algorithm ID 2 or reinterpret ID 1 without an approved registry. The key-record ordering rule also needs to support a canonical two-key set without ambiguous duplicates.

### G2 — Fingerprint construction differs in maturity

The hybrid verifier currently calculates SHA-256 over the supplied raw public-key bytes and compares it with the envelope key ID. The hybrid registry proposal explicitly treats this as a prototype and proposes a future domain-separated, length-framed identifier over a canonical public-key representation.

The enrollment parser merely checks that the fingerprint is 32 bytes. It does not recompute it. Therefore, neither a structurally valid TLV record nor a hybrid key ID should be treated as an authorized identity.

Before implementation, select one reviewed canonical fingerprint function and require identical Node, Java, signer, and registry vectors. Preserve a version identifier so existing prototype fingerprints cannot be silently reinterpreted.

### G3 — Enrollment does not establish possession of both keys

The hybrid verifier tests prove that generated test keys can sign and verify. They do not prove that an enrollment request proves control of the proposed key pair or binds that proof to the chain, validator identity, epoch, activation height, and challenge.

The enrollment TLV has no proof-of-possession signatures. A future enrollment acceptance flow must require both proofs over one canonical, domain-separated challenge and reject if either fails. This must be separate from the later consensus vote-signature operation.

### G4 — Key epoch is not connected to consensus verification

The TLV carries a positive u64 key epoch. The hybrid registry proposal describes activation/retirement heights. The hybrid signature envelope itself carries key identifiers but no registry epoch field. The current consensus verifier does not resolve an authorized key pair by finalized validator-set state and height.

The integration contract must define one authoritative source for the epoch and its activation interval. A signature must not be accepted by combining an Ed25519 key from one epoch with an ML-DSA key from another.

### G5 — Freshness fields have no common semantics

The enrollment TLV carries nonce, challenge context, and freshness reference as byte strings. The signer/witness contract uses a slot tuple, payload commitment, policy generation, request ID, and independently proven freshness checkpoint.

These fields are not interchangeable. Define challenge issuer, expiry, uniqueness scope, one-time consumption, persistence, restart reconciliation, and how enrollment authorization is committed before enabling the key pair.

### G6 — Runtime signer boundary remains single-signature

On main, `signValidatorMessage` accepts a message string and validates one Ed25519 signature. Consensus proposal/vote paths call this helper. The durable local journal protects vote intent and locks, but does not by itself provide signer-side hybrid reservation or an external anti-rollback witness.

The hybrid envelope helpers are not imported by consensus. The enrollment parser is also not imported by runtime. This separation is correct for now and must remain until a complete end-to-end design is approved.

## Required sequence before any runtime integration

1. **Protocol registry decision:** approve algorithm IDs, public-key encodings, fingerprint derivation/versioning, suite identifiers, canonical ordering, and maximum sizes.
2. **Enrollment proof contract:** define one canonical challenge and require valid Ed25519 and ML-DSA-65 proof-of-possession signatures bound to chain, validator, epoch, activation height, and both key IDs.
3. **Durable authorization state:** define the finalized validator-key registry, monotonic epochs, activation/retirement/revocation, crash consistency, backup/restore, and rollback handling.
4. **Freshness/replay contract:** define challenge issuance and consumption plus the relationship to the external witness/freshness anchor. Fail closed if freshness cannot be proven.
5. **Typed signer contract:** replace the string-only production boundary with a versioned structured request; the signer independently reconstructs the canonical consensus payload, reserves the slot durably, and signs only after authorization.
6. **Consensus verifier integration plan:** resolve keys from finalized registry state applicable to the vote height; require both signatures; reject downgrade; verify before state mutation, sync side effects, or quorum accounting.
7. **Compatibility and migration plan:** preserve existing validators unchanged. Any new-validator-only activation must be height/epoch gated, explicit, reversible only through a reviewed recovery protocol, and tested on a separate network before any Testnet trial.
8. **Independent review:** cryptographic, consensus, distributed-systems, storage/recovery, and operational reviews before activation.

## Test plan once the contracts are approved

- Golden cross-language vectors for every key algorithm, encoding version, fingerprint version, and suite.
- Valid dual-key enrollment and rejection of either missing/invalid proof.
- Public-key/fingerprint substitution, swapped key roles, duplicate algorithms, unknown IDs, and mixed key epochs.
- Wrong chain/network/validator/activation height/challenge and expired/replayed challenge.
- Crash/restart during challenge consumption and registry commit.
- Concurrent duplicate enrollment and competing key rotations.
- Old, pending, retired, revoked, and not-yet-active key use at boundary heights.
- Hybrid signature downgrade, mixed-epoch key substitution, and wrong-suite verification.
- Signer/witness crash, timeout, partition, stale policy, and coordinated rollback cases.
- Real consensus-path tests proving rejected hybrid messages cause no state mutation or quorum accounting.

These are acceptance requirements, not tests claimed as already implemented.

## Explicit non-goals and safety boundary

- No algorithm IDs, fingerprint formats, public-key encodings, suite IDs, or freshness semantics are selected here.
- No code changes to enrollment parsing, hybrid crypto, consensus, signer, witness, validator registry, or storage.
- No runtime integration, key migration, or post-quantum activation.
- No change to existing validators, validator weights, Genesis, Testnet, Mainnet, or economics.
- No claim that SmartNode is quantum-proof, unhackable, or ready for real funds.

**Current decision: keep both tracks isolated.** The next implementation must not begin until G1–G5 have approved protocol contracts. The immediate engineering task after those approvals should be a contract-only cross-runtime enrollment vector suite, followed by a stateful registry reference model; not production consensus wiring.
