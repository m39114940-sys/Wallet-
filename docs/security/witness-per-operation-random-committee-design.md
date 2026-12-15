# Per-operation randomized Witness committee design

**Status:** owner-approved architectural direction; protocol specification incomplete; not implemented or production-enabled.

**Scope:** the Witness signer-control plane only. This design does not change SmartNode block consensus, validator selection, Genesis, token economics, EVM, Testnet, Mainnet, or real-funds behavior.

## 1. Owner-approved direction

The owner approved this direction:

- Select a fresh Witness signing committee independently for each logical signing operation.
- Select members from the network-wide registry of eligible, independently operated authorities; do not rely on four permanent Witness operators.
- Use a verifiable cryptographic randomness source combined with canonical mathematical ranking and finalized network context.
- Use the owner-approved hybrid target: a fixed independent set of **4 / 3** plus a fresh network-selected set of **4 / 3** for each operation. Earlier 7 / 5 sizing remains a possible future profile only; it is not part of the currently approved hybrid target.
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

The approved hybrid profile is specified in section 16: fixed group **4/3** AND per-operation network group **4/3**. These are separate authorization domains; do not pool them into a generic 6-of-8 count.

The previously discussed 7/5 network committee is not the current hybrid target. It may be reconsidered only as a separately versioned future profile after formal safety/liveness analysis and explicit approval. No caller, proposer, or selected authority may downgrade or change a profile after the random output is known.

The same applicable quorum rule must be enforced independently for:
- INTENT authorization before private-key use;
- RESULT authorization before the exact signature bytes are released.

All receipts must bind the same operation, digest, committee certificate, fixed-set version, dynamic-registry version, and phase. Duplicate identities never count twice. Conflicting or invalid responses are fatal; an unavailable member may be treated only according to an explicit availability-error policy.

The 3/4 thresholds are design targets, not a standalone proof of BFT safety or liveness. They do not protect against correlated compromise, Sybil control, governance capture, or a broken randomness beacon.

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

## 11. Research checkpoint — candidate beacon families (2026-12-13)

This is a protocol-research checkpoint, not a primitive selection or implementation approval.

### Threshold BLS beacon reference: drand

The published drand specification describes a DKG-created distributed BLS key, private key shares held by participants, and periodic rounds in which a threshold of partial signatures is combined into a publicly verifiable signature; the beacon output is derived by hashing that signature. Its group threshold is specified to be greater than 50% of the group. The specification also supports resharing while preserving the distributed public key.

Relevant primary references:
- https://docs.drand.love/docs/specification/
- https://docs.drand.love/docs/security-model/

This is a useful reference architecture for a distributed, publicly verifiable randomness beacon, but it is **not a drop-in per-operation threshold VRF**. It is a periodically generated beacon. SmartNode could derive an operation-specific seed by hashing a fixed, finalized beacon round output together with the canonical operation context and domain separator, but only if the exact round is precommitted before its output is knowable and every retry reuses that same round and operation context.

### Important availability / selective-release limitation

The drand security model explicitly documents that a participant who can collect enough partials may control when the final beacon is published, and that denial of service against enough participants can halt beacon generation. Therefore, a publicly verifiable threshold beacon alone does not eliminate selective withholding. SmartNode must not respond to a missing/withheld round by trying later rounds until a favorable committee appears. The round-selection rule, deadline, and failure behavior must be fixed before output reveal; a missing round must fail closed or enter a precommitted, non-adaptive recovery rule.

### Threshold ECVRF versus threshold BLS

RFC 9381 specifies single-key ECVRF properties and verification; it does not define a threshold ECVRF protocol. A threshold construction requires its own reviewed protocol, distributed key generation, share verification, complaint handling, proof-combination rules, and security analysis. Do not label a threshold BLS beacon as RFC 9381 VRF.

RFC reference: https://www.rfc-editor.org/rfc/rfc9381/

### Current recommendation

Keep both families under evaluation:
1. A threshold BLS randomness beacon with publicly verifiable outputs, using a protocol implementation with reviewed DKG, threshold, resharing, and withholding behavior.
2. A genuine threshold-VRF construction only if a mature, independently audited implementation and a complete proof/verification contract can be identified.

No primitive is selected yet. Before selection, compare the adversary threshold, output uniqueness, bias resistance, selective-abort behavior, liveness, DKG trust assumptions, resharing, cryptographic implementation provenance, language/runtime compatibility, and independent audit evidence. The SmartNode application layer must additionally prebind the operation ID, request digest, registry snapshot, beacon identifier, and round before the output is available.

## 12. Sybil resistance and authority admission — unresolved policy gate

Repository inspection found verification of a locally supplied, four-entry pinned authority set (unique authority IDs, key IDs, public keys, and revocation flags), but no network-wide authority admission registry or enforceable operator-independence admission process in the current Witness path. A list of distinct public keys is not proof of distinct operators.

Candidate admission signals and their limitations:

| Signal | Useful property | Limitation / attack |
|---|---|---|
| Economic bond or stake | Raises the cost of creating many identities; can support objective slashing for provable protocol violations | Wealth concentration, delegation/cartels, borrowed capital, and governance capture; no stake amount is approved |
| Verified operator identity / legal entity | Can establish accountable operator separation | Jurisdictional exclusion, privacy cost, shell entities, and collusion |
| Infrastructure and network-domain evidence | Helps detect shared hosting, ASN, cloud account, region, or backup domains | Evidence can be spoofed or change; different IPs do not prove independent control |
| Proof of personhood / uniqueness | Can limit one-person-many-identities | Privacy, accessibility, issuer trust, recovery, and global coverage concerns |
| Open admission with rate limits | Easy participation and low gatekeeping | Does not provide strong Sybil resistance by itself |

### Required layered policy shape

Before implementation, the owner/governance must choose an explicit admission model. A candidate layered policy for evaluation is:
1. Stable, privacy-conscious operator identity with an accountable recovery and revocation process.
2. Authority key proof-of-possession and independent key custody; validator keys and Witness receipt keys must not be reused.
3. Evidence of operator, cloud/account, network, storage, and backup-domain separation; treat self-asserted labels as claims, not cryptographic proof.
4. A pre-approved economic or resource commitment only if separately approved in the network economics; never invent a deposit or validator cost in this security change.
5. Public, versioned admission decisions with appeal, rotation, revocation, and delayed activation rules.
6. Committee sampling limits or correlation controls only if their inputs are objectively verifiable and resistant to gaming.

The network must not claim a Byzantine fault bound based only on the number of registered keys. The effective adversarial fraction is measured over independently controlled operators / failure domains, and uncertainty about common control must be handled conservatively.

### Required registry record (future schema proposal)

Each authority membership record should bind: stable authority ID, current signing-key ID and proof-of-possession, admission-policy version, operator-identity commitment, independence-evidence references, failure-domain claims, activation height, expiry/review height, revocation state, and the finalized registry snapshot version. Sensitive identity evidence should not be placed in public chain state; publish privacy-preserving commitments and retain governed evidence off-chain.

No admission method is selected in this change. Economic thresholds, identity requirements, and legal/operator attestations require an explicit owner/governance decision and threat-model review before they become protocol rules.

## 13. Separate the randomness producer from the committee being selected

The operation's selected Witness committee must not be responsible for producing the randomness that selects that same committee. That would create a circular dependency and give candidate signers an opportunity to influence their own selection.

The randomness source must be finalized and independently verifiable **before** committee derivation. Its operator set, DKG / beacon keys, governance, and operational failure domain must be separately identified from the per-operation Witness committee. At minimum:
- no selected Witness member may unilaterally choose, alter, or suppress the beacon output;
- beacon signing keys are distinct from validator keys, Witness receipt keys, and provider keys;
- the beacon public parameters and exact round are pinned by a versioned protocol configuration before the operation's random output is known;
- the operation ID, request digest, registry snapshot, committee profile, and beacon round are durably fixed before output reveal;
- the operation-specific seed is derived with a domain-separated hash over the verified beacon output and the exact canonical operation context;
- every node rejects a beacon from an unapproved chain / group key, wrong round, stale predecessor, or mismatched context.

A long-lived or epoch-based distributed beacon can therefore coexist with per-operation Witness committees: the beacon's output changes by round, while each signing operation derives a distinct seed from that output plus its own immutable context. The beacon committee is a randomness service, not a permanent Witness signing committee.

If operational separation cannot be established, the system must document the correlated-control risk and must not claim that the randomness source prevents the selected Witness operators from biasing their own selection.

## 14. Deterministic ranking profile (candidate algorithm, not activated)

To make committee selection independently implementable and testable, the initial uniform-ranking candidate is:

1. Freeze the eligible authority registry snapshot at finalized height H and compute its canonical digest. The snapshot must contain stable authority IDs and the membership/key status valid at H.
2. Fix the committee profile (k and q) from the versioned security policy before the beacon output for this operation is revealed.
3. Verify the beacon output and proof against the precommitted beacon group key, protocol version, and exact round.
4. Construct a canonical context encoding that includes protocol domain, chain ID, Genesis hash, operation ID, request digest, consensus height/round/type, registry version/digest, profile ID, beacon ID, and round.
5. For each eligible authority ID, calculate:

   `score = SHA-256("SNN-WITNESS-COMMITTEE-SCORE-v1\n" || canonical_context || beacon_output || canonical_authority_id)`

6. Sort by the 32-byte score in unsigned lexicographic byte order; break an impossible/equivalent score tie by canonical authority-ID bytes. Select the first k distinct authorities.
7. Construct a committee certificate binding the full context, beacon proof digest, registry digest, profile, ordered member IDs, k, and q.

This uses hash ranking rather than reducing a hash integer modulo registry size, avoiding modulo-reduction bias. Under the assumption that the beacon output is unpredictable and unbiased and SHA-256 behaves as a secure pseudorandom function in this domain-separated use, scores induce a deterministic pseudorandom ordering. The hash does not repair a biased or selectively withheld beacon.

### Mandatory validation vectors

Before implementation is accepted, publish cross-language vectors covering:
- canonical byte encoding and rejection of non-canonical / duplicate-key encodings;
- same context + same beacon output + same registry = byte-identical scores, order, and certificate;
- changing any bound field changes the derived ranking input;
- revoked, expired, not-yet-active, duplicate-ID, and duplicate-key authorities are excluded or rejected according to the registry state machine;
- profile is fixed before reveal and cannot be downgraded after observing the output;
- score collisions use the specified authority-ID tie-break;
- no modulo selection or caller-supplied member ordering is accepted;
- all implementations reject an invalid beacon proof before ranking.

This algorithm remains a candidate pending primitive selection, formal review, and independent test vectors. Do not merge it into production committee selection or treat the pseudorandom ranking as a substitute for Sybil-resistant admission.

## 15. Authority registry lifecycle and immutable snapshots

This section defines a lifecycle model for future implementation. It deliberately does **not** choose the unresolved Sybil/admission policy, identity provider, bond amount, or governance authority. Those remain explicit policy inputs.

### 15.1 Membership states

An authority record must have exactly one protocol state at a given finalized registry version:

| State | Meaning | Eligible for a new operation snapshot? |
|---|---|---:|
| `PROPOSED` | Application submitted; evidence and key proof are not yet accepted | No |
| `UNDER_REVIEW` | Admission checks are being evaluated | No |
| `APPROVED_PENDING` | Admission decision accepted, but activation height has not finalized | No |
| `ACTIVE` | Admission and activation are finalized; key and policy versions are current | Yes |
| `SUSPENDED` | Temporarily excluded by a finalized security/governance action | No |
| `EXITING` | Voluntary exit accepted; new operations are prohibited after its finalized effective height | No after effective height |
| `EXPIRED` | Membership validity/review window ended without finalized renewal | No |
| `REVOKED` | Permanently or indefinitely removed by a finalized revocation decision | No |

A state transition must be an authenticated, versioned registry event. Clients must reject unknown states, illegal transitions, missing event sequence numbers, duplicate authority IDs, and conflicting updates. A local node's unfinalized opinion must never alter eligibility.

### 15.2 Allowed transitions

The initial transition graph is:

- `PROPOSED -> UNDER_REVIEW` when a complete application is accepted for review.
- `UNDER_REVIEW -> APPROVED_PENDING` only after all checks required by the then-approved admission-policy version pass.
- `UNDER_REVIEW -> REVOKED` for a rejected application only if the governance rules define that terminal rejection state; otherwise retain a distinct rejected/tombstoned record in the registry event history.
- `APPROVED_PENDING -> ACTIVE` only after the activation height and approval event are finalized.
- `ACTIVE -> SUSPENDED`, `EXITING`, `EXPIRED`, or `REVOKED` only through the applicable finalized policy event or deterministic expiry rule.
- `SUSPENDED -> ACTIVE` only through a finalized reinstatement event that revalidates key status and admission requirements.
- `EXITING -> EXPIRED` after its effective exit height; it must not silently return to ACTIVE.
- `EXPIRED -> APPROVED_PENDING` only through an explicit renewal/re-admission event and a new activation height.
- `REVOKED` is terminal for that authority identity. Re-entry, if permitted by future governance, must use a new identity and must not erase the old record or its history.

No direct transition may skip review, approval, or finalization. Emergency suspension/revocation may have a separately specified fast path, but its authority, evidence, appeal, and finalization semantics must be approved before implementation.

### 15.3 Snapshot eligibility and operation pinning

For an operation bound to finalized registry snapshot version V at height H:

1. Include only records that are `ACTIVE` at H, whose activation height is at or below H, whose expiry/review height is above H, and whose signing key is valid and not revoked at H.
2. Sort and encode records using the future canonical registry encoding; reject duplicate authority IDs and duplicate active signing-key IDs unless an explicitly reviewed key-sharing policy says otherwise.
3. Compute and pin the complete snapshot digest, version V, and height/hash H in the operation context before beacon output reveal.
4. A later admission, suspension, exit, expiry, key rotation, or revocation creates a later registry version. It must not mutate the already-pinned snapshot or silently change the committee for an operation already bound to V.
5. Whether an emergency revocation invalidates an in-flight operation must be a deterministic, versioned rule. It cannot be decided ad hoc by the coordinator after seeing the selected committee or collected signatures. Until that rule is approved, the safe default is to stop release and require explicit recovery/reconciliation rather than substitute members.

The registry snapshot is immutable historical input. A node must be able to reconstruct and verify the exact record set and digest for any still-valid operation, including after restart.

### 15.4 Key rotation and authority continuity

Authority identity and signing-key identity are separate:

- A stable authority ID identifies the admitted operator record; a key ID identifies one specific public key and algorithm/version.
- Rotation is an explicit finalized event with old-key/new-key binding, proof of possession for the new key, activation height, and retirement height for the old key.
- An operation snapshot uses only the key version valid at its pinned height. A retry must not switch to a newly rotated key.
- A compromised-key revocation must be explicit and auditable. It must not erase old signatures or rewrite historical registry snapshots.
- Reusing validator consensus keys, beacon keys, provider credentials, or other authority receipt keys is prohibited unless a separate cryptographic review explicitly approves a narrowly defined exception.

### 15.5 Deterministic expiry, suspension, and recovery

Expiry is derived from finalized height and the record's committed validity fields, not from a node's wall clock. A node that cannot prove the relevant registry version is finalized must fail closed for new committee derivations.

Suspension and revocation events must include a reason code, policy version, effective height, authorizing proof, and event sequence. Sensitive operator evidence remains off-chain; the registry stores only the minimum privacy-preserving commitments needed for deterministic verification and audit.

If registry data is unavailable, inconsistent, rolled back, or cannot reproduce the pinned digest, no new committee may be derived. Recovery must retrieve the exact finalized snapshot or halt; it must never substitute a newer snapshot to complete an old operation.

### 15.6 Open governance decisions (not silently defaulted)

Before registry implementation is activated, the owner/governance must approve:
- who may propose, approve, suspend, reinstate, and revoke an authority;
- what operator-independence evidence is mandatory and how often it is reviewed;
- the Sybil-resistance model and its privacy, appeal, and geographic-access implications;
- activation delays, membership validity windows, and renewal rules;
- emergency revocation behavior for already-bound operations;
- registry finality source, canonical encoding, and historical retention requirements.

Until these decisions are explicit, this lifecycle is a safety-oriented specification candidate only. It does not authorize admission of new authorities or change the currently implemented four-authority runtime.



## 16. Hybrid independent Witness authorization: 4 fixed + 4 network-selected

**Owner-approved design direction (2026-12-13):** each sensitive signing operation is authorized by two distinct groups: four identity-verified, independently operated fixed authorities whose membership is stable only for a bounded term, plus four authorities selected afresh from the eligible network pool for that operation. This is a design direction, not an activated protocol.

### 16.1 Two independent authorization domains

For each operation, define:

- **Fixed Independent Authority Set (F):** exactly four admitted operators with verified identity/accountability and evidence of operational independence. The set remains stable during its approved term, but is subject to staggered replacement through multi-party governance. It is not a permanent list and must not be self-perpetuating.
- **Dynamic Network Witness Set (D):** exactly four distinct authorities selected per operation from the finalized, Sybil-resistant eligible network registry using the approved randomness and deterministic ranking process.

The two sets must be disjoint by authority identity and, to the extent reasonably verifiable, by controlling operator, beneficial ownership, key custody, infrastructure account, hosting/network domain, backup domain, and administrative control. If independence cannot be established, the overlap/correlation must be treated as a security failure, not papered over by distinct public keys.

### 16.2 Dual quorum — no pooled 6-of-8 shortcut

The proposed authorization rule is:

- at least **3 valid signatures from F (3-of-4)**; AND
- at least **3 valid signatures from D (3-of-4)**.

That is six signatures in total, but the rule is two separate quorums. A pooled 6-of-8 count is forbidden: 4 fixed + 2 dynamic, or 2 fixed + 4 dynamic, must fail. Duplicate identities, duplicate keys, cross-domain reuse, stale membership proofs, invalid signatures, and mismatched operation bindings do not count.

Apply the same dual-quorum rule independently to both phases:
1. **INTENT:** authorization before the validator private-key operation.
2. **RESULT:** authorization of the exact resulting signature bytes before release.

Every receipt binds the same operation ID, request digest, chain/Genesis domain, committee certificate, fixed-set version, dynamic-registry snapshot, beacon identifier/round, phase, and protocol version. A timeout is UNKNOWN and must be reconciled against the same operation; it must not trigger a replacement committee or a new beacon round.

### 16.3 Threat-model value and limits

- Compromise of all four dynamic members does not by itself satisfy the fixed 3-of-4 quorum.
- Compromise of all four fixed members does not by itself satisfy the dynamic 3-of-4 quorum.
- Under the simplified independent-compromise model, an attacker needs at least three members in **each** domain to authorize a malicious operation.
- This protection collapses if the domains share a controlling operator, identity issuer, cloud account, key custodian, governance controller, or other correlated failure domain.
- The dual quorum does not protect against a compromised signer key, a compromised coordinator, an invalid operation-binding implementation, a broken beacon, or a malicious/incorrect consensus rule unless those threats are separately addressed.

The 3-of-4 thresholds are the approved design candidate for this hybrid profile, not a proof of BFT safety on their own. Formal analysis must account for intersection properties, Byzantine behavior, liveness, equivocation, partial synchrony, and correlated compromise before production activation.

### 16.4 Fixed-authority identity and independence admission

The fixed set is not merely four pinned public keys. Each member must pass a versioned admission process that includes, at minimum:

- a documented identity/accountability verification protocol and an auditable decision;
- proof of possession and controlled activation of dedicated Witness keys;
- separation of Witness keys from validator consensus, mining, beacon, provider, and personal wallet keys;
- review of beneficial control and affiliated entities to detect multiple seats under common control;
- evidence and periodic review of infrastructure, cloud/account, network, storage, backup, and administrative separation;
- key rotation, compromise reporting, suspension, revocation, appeal, and recovery procedures;
- privacy-preserving public commitments rather than publishing sensitive identity documents or personal data on-chain.

An identity check alone does not prove operational independence. A legal entity can control several nominal operators; IP/ASN diversity alone is not proof of separate ownership. The admission policy must assess common control and correlated failure domains.

### 16.5 Bounded terms and gradual multi-party rotation

The fixed set is stable only within a bounded, versioned term. It must not remain unchanged indefinitely. Rotation must be gradual and governed by multiple independent constituencies:

- publish the proposed replacement, evidence, key proof, affiliations, and independence assessment before activation;
- require approval under a separately specified multi-party governance rule; no single fixed authority, the fixed group alone, or the dynamic committee for one operation may unilaterally appoint its successor;
- stagger seat replacement so the whole fixed set is not replaced in one transition; the recommended initial policy is at most one seat per rotation event, subject to formal liveness and capture analysis;
- use a delayed activation height and an overlap/transition procedure that is deterministic and replayable;
- preserve historical set versions so an in-flight operation remains bound to its original fixed-set version, except for a separately specified emergency key-revocation rule;
- make expiry, suspension, emergency replacement, appeal, and failed-governance behavior explicit and deterministic.

**Not yet specified or approved:** exact term length, rotation interval, governance constituencies and their weights, approval thresholds, identity-verification providers/protocols, evidence-retention rules, and emergency replacement authority. Do not invent these values in code or Genesis. The protocol cannot be activated until these policy inputs are approved and threat-modelled.

### 16.6 What the Bitcoin analogy does — and does not — mean

Bitcoin is a useful reference for one narrow property: proof-of-work makes block-production influence depend on expended computational resources rather than the number of identities, so creating many node identities alone does not create equivalent mining influence. Bitcoin does **not** verify the real-world identity of miners, and it does not use a permanent four-member identity-verified authority committee.

SmartNode must therefore keep these concepts separate:

- PoW contributes resource-cost-based Sybil resistance to the mining/consensus layer.
- PoS or other validator eligibility rules govern the validator participation defined by SmartNode's approved consensus.
- The dynamic Witness pool needs its own explicit Sybil-resistant admission/election policy. Mining hash power must not automatically be treated as proof of independent operator identity.
- The fixed Witness set provides a separate identity/accountability and operational-independence layer.

No new mining rule, validator weight, stake amount, reward, fee, Genesis parameter, or consensus behavior is selected by this design. Any coupling between mining/PoS weight and Witness eligibility requires a separate specification and owner approval.

### 16.7 Required implementation migration

The current four-authority 3-of-4 code cannot be made compliant by merely adding four more public keys. A coordinated migration must cover:

1. versioned fixed-set registry, identity evidence commitments, key lifecycle, bounded terms, and governance transitions;
2. network-wide eligible authority registry and Sybil admission policy;
3. independent-set and failure-domain checks between F and D;
4. per-operation randomness and deterministic selection of D;
5. dual-quorum certificate format with separate F and D signer lists and thresholds;
6. dual-quorum INTENT and RESULT receipt verification, including duplicate/cross-domain rejection;
7. durable operation binding, anti-rollback, provider idempotency/fencing, and unknown-outcome recovery;
8. CLI/journal integration and all production signer entry points;
9. fault-injection tests for capture of either group, correlated control, governance capture, rotation overlap, expired/revoked members, beacon withholding, and partial outages;
10. independent cryptographic, protocol, and operational review.

Until this migration is complete, the existing 4-authority 3-of-4 runtime remains a legacy implementation baseline only. It does not implement the 4-fixed + 4-dynamic dual-quorum design and must remain behind the existing production signer fail-closed gate.


### 16.8 Cross-domain collusion: fixed authorities + community authorities

This is an explicit adversary case, not an edge condition. An attacker may coordinate, bribe, coerce, compromise, or gain common administrative control over members of both F and D. The dual 3-of-4 rule prevents one group from substituting for the other, but **does not** prevent a cartel that controls at least three effective members in each group. Counting six signatures is not evidence that six independent decision-makers acted.

#### Attack cases and required interpretation

| Attack case | What the dual quorum guarantees | Remaining risk / required response |
|---|---|---|
| Cartel controls 3+ members of D but fewer than 3 of F | F quorum is not met | Reject authorization; do not lower the threshold |
| Cartel controls 3+ members of F but fewer than 3 of D | D quorum is not met | Reject authorization; do not lower the threshold |
| Same beneficial controller controls 3 members in F and 3 in D through affiliates | Nothing: both numerical quorums may pass | Treat as one correlated control domain; admission/selection must prevent or detect this concentration |
| Different keys and hosting providers, but shared owner, administrator, recovery custodian, or coercing sponsor | Key and infrastructure diversity can be superficial | Independence review must assess effective control, not just key/IP/cloud diversity |
| A governance coalition captures fixed-seat rotation and also dominates dynamic admission | Both groups may become captured over time | Separate governance constituencies, delayed transitions, public audit commitments, and independent challenge process are required |
| A selected member is bribed or coerced after committee selection | Cryptographic signatures remain valid | Cryptography cannot prove voluntariness; use accountability, monitoring, rotation, evidence-based suspension, and incident recovery |

#### Mandatory cross-domain independence controls

1. **Control-domain graph:** maintain confidential, auditable relationships among authority IDs, beneficial controllers, affiliated entities, key custodians, administrators, cloud accounts, infrastructure operators, recovery agents, and governance sponsors. Public outputs should expose only privacy-preserving commitments and policy outcomes, not sensitive personal records.
2. **One effective controller, one independence domain:** aliases, subsidiaries, nominees, shared administrators, delegated key custody, and common recovery control must be grouped when they create practical unilateral influence. Distinct legal names or public keys do not create independence.
3. **Cross-set exclusion:** a dynamic candidate must be excluded if its effective control domain overlaps any fixed authority's domain. The same rule applies to indirect and material control, not merely exact authority-ID equality.
4. **Concentration limits:** the eligible registry and selection policy must prevent one identified control domain or tightly affiliated cluster from occupying enough seats to satisfy either quorum, and especially both quorums. The exact registry-wide cap and evidence standard are unresolved policy decisions; do not invent numeric caps or silently encode them.
5. **Selection after eligibility filtering:** derive D only from a finalized snapshot whose independence classifications and exclusions were fixed before the beacon output is revealed. Never remove or add candidates after seeing the random result to obtain a preferred committee. If fewer than four eligible independent candidates remain, fail closed or use only a separately precommitted, governance-approved recovery rule.
6. **Independent governance:** fixed-seat appointment, dynamic-pool admission, suspension, and appeals must not all be controlled by the same constituency. No fixed authority or fixed-set majority may appoint its own successors or waive a conflict finding.
7. **Continuous revalidation:** periodically and event-triggeredly reassess ownership, control, key custody, hosting, recovery, and affiliation changes. A material undisclosed change triggers a review and, where policy permits, prospective suspension/revocation. Preserve historical snapshots for audit.
8. **Evidence and challenge:** publish signed, privacy-preserving admission decisions, conflict-of-interest declarations, policy versions, and audit commitments. Provide an independent challenge/appeal path with bounded deadlines and protection against malicious mass-reporting.
9. **Incident response:** suspected collusion, coercion, bribery, or common compromise must freeze release for affected operations while evidence is assessed. Do not automatically substitute a new committee for an operation already bound to a certificate. Reconcile the operation under a deterministic, pre-approved recovery procedure.
10. **No false cryptographic claim:** signatures prove control of keys and integrity of signed statements; they do not prove real-world independence, honesty, lack of coercion, or absence of collusion.

#### Safety invariant and residual risk

The protocol must enforce both numerical quorum and the approved independence policy. A candidate acceptance invariant is:

- at least three valid F receipts and three valid D receipts for the same immutable operation and phase;
- no duplicate authority, key, or effective-control domain across F and D;
- no control domain may contribute more than the approved policy limit within either set or across the combined authorization;
- the registry snapshot, conflict classifications, and policy version are finalized before beacon reveal and cryptographically bound into the committee certificate.

The final concentration limits, definitions of material control/affiliation, evidence issuers, privacy model, review cadence, challenge authority, and emergency response powers remain unresolved governance inputs. This design must not claim protection against a fully coordinated cartel that captures the admission and governance processes themselves. That residual risk requires genuinely independent oversight outside the captured process, transparent audits, and a credible ability to replace compromised authorities.

**Acceptance tests required before activation:** model at least (a) 3 fixed + 3 dynamic seats controlled by one cartel through affiliates, (b) shared key custodian with separate operators, (c) shared cloud administrator with separate accounts, (d) governance capture of fixed rotation and dynamic admission, (e) post-selection bribery/coercion report, (f) incomplete or conflicting independence evidence, and (g) too few independent candidates after filtering. Cases (a)-(f) must not be treated as independent merely because authority IDs and keys differ; case (g) must fail closed rather than weaken either quorum.
