# Validator Enrollment Reference Model — Gap Review

**Status:** source-based review of the test-only reference model in PR #139  
**Scope:** documentation only; no implementation or protocol decision  
**Safety:** keep the model isolated; do not connect it to runtime, consensus, signer, witness, registry storage, Testnet, or Mainnet

## Executive conclusion

PR #139 is a useful in-memory state-machine prototype. It already exercises duplicate identity/key rejection, basic proof-record matching, membership gating, sequential key epochs, retired-key reservation, unresolved signing outcomes, freshness assertions, quarantine, and test snapshot validation.

It is not yet a complete executable realization of the key-epoch contract. Important properties are represented only by caller-controlled booleans or local test snapshots, and several lifecycle transitions and replay/idempotency cases are absent. Green tests must not be interpreted as proof of cryptographic authorization, durable atomicity, or rollback resistance.

## Findings

### R1 — Proof-of-possession is simulated, not verified

The proof validator accepts a caller-supplied valid=true field. It compares algorithm, fingerprint, and challenge digest, but performs no signature verification and does not reconstruct the challenge preimage. Any caller can fabricate a passing proof object.

**Required boundary:** keep this as a test-only trusted-evidence input. Do not describe it as cryptographic PoP. A future verifier must independently verify each required key proof over a canonical challenge whose chain, network, validator, nonce, operation, epoch, suite, key identity, and freshness context are reconstructed by the verifier.

### R2 — Challenge/domain binding is incomplete

The model checks a digest-shaped value and equality between proof records. It does not prove that the digest commits to the actual enrollment fields, distinguish ENROLL from ROTATE, bind a network/chain activation authority, or enforce expiry/one-time consumption.

**Required boundary:** no challenge format or hash algorithm is selected here. These remain protocol decisions and require cross-runtime vectors before implementation.

### R3 — Activation and rotation evidence are caller assertions

Activation trusts membershipAuthorized, durableCommit, signerGateReady, and membershipTransitionValid. Rotation similarly trusts transitionAuthorized and durableCommit. These booleans model gate presence but do not establish independent authority, write-ahead durability, authenticated receipts, or consensus validity.

**Required boundary:** treat them as mock inputs only. A later persistence/witness design must define verifiable evidence and trust domains before integration.

### R4 — No activation-height or effective-interval model

Records contain key epoch and registry version but no effective activation height, retirement height, or finalized transition reference. The model cannot resolve which key epoch is valid for a historical consensus height or test boundary-height behavior.

**Required boundary:** do not invent activation heights. Add them only after validator-set transition and finalized-registry semantics are approved.

### R5 — Lifecycle transitions are incomplete

The model can activate and quarantine, but has no explicit operations for suspension, resumption, retirement, or revocation. Snapshot validation recognizes SUSPENDED and RETIRED values, although ordinary model methods cannot produce those states. Quarantine is a direct status assignment without a typed reason or authenticated recovery transition.

**Required boundary:** signing must remain fail-closed for every non-ACTIVE state. Do not add resume/revoke/recovery semantics until authority and recovery ceremony are specified.

### R6 — Retry/idempotency and concurrency are not demonstrated

Duplicate enrollment is rejected, but an exact retry after a lost response is not distinguished from a conflicting replay. There is no operation ID, canonical request commitment, consumed-challenge set, or concurrent transition test. Synchronous in-memory methods do not demonstrate storage-level compare-and-swap or multi-process serialization.

**Required boundary:** model exact retry versus changed-payload replay only after stable request identity and challenge-consumption contracts are approved. Do not claim concurrency safety from this model.

### R7 — Snapshot restore is structural, not authenticated

snapshotForTest and restoreForTest validate shape and cross-identity fingerprint reuse, but the snapshot has no authenticated root, monotonic external anchor, or witness receipt. A prior valid snapshot can be restored and will restore its earlier epoch.

**Required boundary:** the existing test correctly disclaims durable/external anti-rollback. Never use these methods for production persistence or recovery.

### R8 — Epoch and registry version are local model counters

The model increments keyEpoch and registryVersion in process memory. Matching freshness fields are supplied by the caller and are not authenticated. This checks consistency of test fixtures, not monotonicity against coordinated rollback of chain state and local state.

**Required boundary:** external freshness remains a separate design requirement; a local counter/journal is insufficient.

### R9 — Key-set shape is intentionally generic

The model permits one to four sorted algorithm labels. It does not enforce a particular hybrid pair, algorithm identifier mapping, public-key encoding, fingerprint derivation, or suite-to-key compatibility. This is appropriate while those protocol choices remain unresolved, but it does not prove Ed25519 + ML-DSA-65 interoperability.

## Recommended next sequence

1. Keep PR #139 test-only and unmerged while its prerequisite contract and security review are pending.
2. Resolve protocol schema, key-suite registry, fingerprint, challenge, and PoP requirements before strengthening proof semantics.
3. Define finalized activation/retirement-height semantics and authenticated transition references.
4. Specify external freshness/witness assumptions and crash/restore behavior independently of the local snapshot.
5. Then extend the reference model with typed lifecycle transitions and exact-retry/replay cases, using explicit mock evidence adapters that cannot be mistaken for cryptographic verification.
6. Require tests proving every rejected transition leaves the complete prior record unchanged.
7. Only after review should an isolated fake-witness signer-gate prototype be considered.

## Non-goals

- No changes to production source, consensus, signer, witness, storage, cryptographic algorithms, key formats, or protocol IDs.
- No activation-height, quorum, fingerprint, challenge, or revocation policy is selected.
- No change to existing validators or legacy consensus behavior.
- No Testnet/Mainnet/Genesis/economic changes.
- No claim of post-quantum consensus protection or real-funds readiness.

**Decision:** PR #139 is a useful test-only model, but the next safe work is to close the contract gaps above—not to wire the model into SmartNode runtime.