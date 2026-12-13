# Per-operation randomized Witness committee design

**Status:** owner-approved architectural direction; protocol specification incomplete; not implemented or production-enabled.

**Scope:** the Witness signer-control plane only. This design does not change SmartNode block consensus, validator selection, Genesis, token economics, EVM, Testnet, Mainnet, or real-funds behavior.

## 1. Owner-approved direction

The owner approved this direction:

- Select a fresh Witness signing committee independently for each logical signing operation.
- Select members from the network-wide registry of eligible, independently operated authorities; do not rely on four permanent Witness operators.
- Use a verifiable cryptographic randomness source combined with canonical mathematical ranking and finalized network context.
- Support a small committee profile of **4 members / 3 signatures** and an expanded profile of **7 members / 5 signatures**, with a versioned path to larger committees.
- Bind the selected committee and its proof to the exact operation. Retries of one operation must reuse the same operation ID, seed, committee, and request digest.
- Fail closed if the randomness proof, committee snapshot, or required quorum cannot be verified.

This is approval of the direction, not approval of an implementation or production deployment.

## 2. Why four permanently pinned authorities are not the target topology

A permanent four-authority set creates concentration, conflict-of-interest, availability, and governance risks as the network grows. The long-term authority registry should be broader than any one signing committee.

Authority identity and membership remain controlled protocol state:
- Every eligible authority has a stable cryptographic identity and a versioned membership record.
- Eligibility requires admission checks that address operator independence, key custody, infrastructure, backup, and network domains.
- Multiple machines controlled by one operator or organization must not automatically count as independent authorities.
- New identities cannot join the eligible snapshot merely by creating more keys. Sybil resistance and admission policy are consensus-critical inputs and must be specified before activation.
- Membership changes are finalized and versioned. An operation is bound to one immutable authority-set snapshot.

A large registry alone does not prove decentralization. Operational independence needs deployment evidence and an enforceable admission policy.

## 3. Canonical per-operation context

Before randomness is requested, the signer must durably bind the operation to a single canonical tuple containing at least:

- protocol and domain-separation version;
- chain ID and Genesis hash;
- stable 256-bit operation ID;
- canonical request digest and exact message digest;
- operation type, consensus height, and consensus round;
- authority-set version and finalized registry snapshot digest;
- finalized consensus height/hash used as public network context;
- randomness-beacon round / predecessor identifier.

All fields require a canonical byte encoding. Reject missing, extra, malformed, stale, cross-chain, or mismatched fields. The request digest and operation identity must be fixed before the random output can be observed.

## 4. Randomness source: requirements, not an implementation claim

The random value must not be Math.random(), a local timestamp, a node-selected nonce, or a raw block hash treated as unbiased entropy.

The required source is a **distributed, verifiable randomness beacon with a VRF-based evaluation interface**. It must provide:
- a unique output for the exact canonical operation context;
- a publicly verifiable proof;
- no single operator able to choose among multiple valid outputs;
- no single operator able to bias the output by selectively publishing or withholding a result;
- threshold availability under the documented Byzantine fault bound;
- deterministic verification by every honest participant;
- domain separation and replay protection;
- a defined timeout / recovery rule that does not permit re-rolling the same operation until a favorable committee appears.

The cryptographic construction is still an open design gate. A threshold VRF, or a rigorously equivalent distributed beacon with a VRF-compatible proof contract, must be evaluated and independently reviewed. Do not assume that ordinary single-key ECVRF automatically becomes a threshold VRF.

### Existing implementation warning

The current chain/vrf.js implements RFC 9381 ECVRF with JavaScript BigInt scalar arithmetic. Its own source documents that the arithmetic is variable-time and is not suitable for production secret-key operations without a hardened, audited replacement. It is not a production randomness beacon, does not provide threshold evaluation, and must not be wired into this Witness selection path as-is.

VRF keys must be distinct from validator consensus-signing keys and Witness receipt-signing keys. Key generation, storage, rotation, revocation, and recovery require their own reviewed lifecycle.

## 5. Deterministic committee derivation

Once a valid beacon output and proof exist, every node derives the same committee from the same finalized registry snapshot.

A proposed deterministic derivation is:

1. Verify the beacon proof against the exact operation context and the approved beacon public parameters.
2. Compute a domain-separated score for each eligible authority from the beacon output and its stable authority ID.
3. Sort scores lexicographically, with authority ID as the deterministic tie-breaker.
4. Select exactly k distinct authorities according to the precommitted committee profile.
5. Bind the ordered selected IDs, committee size, threshold, registry version/digest, operation ID, and beacon proof digest into the committee certificate.

The score/ranking calculation is public deterministic mathematics; the unpredictability must come from the distributed beacon, not from the hash function itself.

Do not introduce stake-weighted selection, geographic weighting, or operator scoring until their rules and manipulation resistance are separately specified and approved. The initial ranking policy should be uniform over the admitted eligible-authority set, subject to a Sybil-resistant admission layer.

## 6. Committee profiles and quorum

| Profile | Selected authorities | Required valid signatures | Byzantine fault target |
|---|---:|---:|---:|
| Small | 4 | 3 | 1 |
| Expanded | 7 | 5 | 2 |

The profile is selected by a versioned network security policy before the operation starts. A caller, proposer, or selected authority cannot downgrade the profile after seeing the random output.

The threshold applies independently to both:
- INTENT authorization before private-key use;
- RESULT authorization before the exact signature bytes are released.

All receipts must bind the same operation, digest, committee certificate, authority-set version, and phase. Duplicate identities never count twice. Conflicting or invalid responses are fatal; an unavailable member may be treated only according to an explicit availability-error policy.

The fault targets above assume the corresponding BFT protocol and independently operated authorities. They are not a guarantee against correlated compromise, Sybil control, or a broken randomness beacon.

## 7. Anti-grinding, retry, and failure rules

- Persist the operation ID, request digest, randomness request context, beacon round, and resulting committee before contacting selected authorities.
- A retry of the same operation reuses exactly the same operation ID, request digest, beacon context, and committee.
- Never request a new random output merely because a selected authority is unavailable or the committee is unfavorable.
- A changed message or consensus tuple is a different operation and must pass the protocol's transaction/consensus replay controls; changing an operation ID must not become a way to grind committee outcomes.
- If beacon generation is unavailable, ambiguous, or produces conflicting evidence, stop the operation. Do not fall back to a locally generated seed or a smaller quorum.
- Any fallback beacon round or committee profile must be precommitted by protocol rules and must not be chosen adaptively after seeing a prior output.
- A timeout is UNKNOWN until reconciled. It is not proof that no beacon output or authority transition occurred.

## 8. Required implementation sequence

1. **Protocol research and threat model:** compare threshold-VRF and distributed-beacon constructions, selective-abort resistance, DKG, key rotation, and proof-verification contracts. Select no primitive until its implementation provenance and audit status are known.
2. **Membership and Sybil policy:** specify operator identity, admission, independence evidence, revocation, and snapshot finalization.
3. **Canonical encoding and vectors:** define byte-level operation context and independent cross-language test vectors.
4. **Randomness beacon:** implement behind an inactive versioned interface; test proof validity, output uniqueness, unavailable participants, equivocation, replay, and selective withholding.
5. **Committee derivation:** implement deterministic score calculation, tie-breaking, exact 4/3 and 7/5 profiles, and committee-certificate verification.
6. **Witness generalization:** replace hard-coded four-authority assumptions across preflight, receipts, INTENT, key invocation, RESULT, coordinator, checkpoint recovery, and tests as one coordinated compatibility migration.
7. **Signer integration:** only after the above, wire the selected committee certificate into the real signer operation path and require INTENT and RESULT quorums.
8. **Fault injection and independent review:** test Sybil concentration, biased/withheld beacon shares, stale registry versions, profile downgrade, duplicate members, operation-ID grinding, lost acknowledgements, crashes, and rollback.

## 9. Current repository constraints

The existing Witness v2 code is explicitly four-authority / 3-of-4 in several modules, including:
- node/witness-authority-preflight.js;
- node/witness-authority-state.js;
- node/witness-authority-receipts.js;
- node/witness-v2-intent-authorization.js;
- node/witness-v2-key-invocation.js;
- node/witness-v2-result-authorization.js;
- node/witness-independent-quorum-coordinator.js.

Changing only the committee selector would be unsafe: every phase, certificate validator, durable checkpoint, recovery path, and test must agree on the same versioned committee and threshold. The existing 4/3 flow remains the only currently implemented Witness quorum profile; 7/5 and per-operation random selection are not implemented.

The actual ValidatorSignerJournal.signOne() and CLI integration, provider-side operation-ID idempotency/fencing, independently operated rollback-resistant anchor, and unknown-outcome recovery remain separate production blockers. This design does not close them.

## 10. Explicit non-goals

This document does not:
- activate a new consensus version or alter existing Testnet;
- change Genesis or validator membership;
- replace or enable the current proposer-selection rule;
- claim that the current chain/vrf.js is production-safe;
- approve a particular threshold-VRF library or beacon protocol;
- enable real validator signing or Mainnet;
- claim that a random committee is independent merely because its members have different public keys.

## Acceptance gate

No implementation may be called production-ready until independent reviewers can verify that:
1. all honest nodes derive the same committee from the same finalized context;
2. no single operator can bias or selectively reroll the output;
3. a Sybil attacker cannot cheaply dominate the eligible registry;
4. every operation and retry is bound to one immutable committee certificate;
5. both INTENT and RESULT enforce the selected threshold;
6. profile downgrade, duplicate identities, stale snapshots, and conflicting proofs fail closed;
7. the complete signer runtime uses the same committee protocol end-to-end.
