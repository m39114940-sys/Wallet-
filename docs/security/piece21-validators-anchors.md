# Piece 21: validators and independent anchors (roadmap 3.2)

Date: 2026-12-28. Status: design plus isolated, testable policy modules. Nothing in
this piece is wired into consensus, node startup, CLI, Genesis, or Mainnet
economics. All runtime activation flags default OFF.

## A. Role and trust-tier model

Network roles are defined separately in `node/role-trust-model.js`:
`producer`, `validator`, `anchor`, `witness`, and `miner`.

| Role | Server | Phone | Notes |
| --- | --- | --- | --- |
| Block producer | yes | no | Needs the consensus/validator runtime and stable connectivity. |
| Validator | yes | no | Holds validator signing identity and durable state. |
| Independent anchor | yes | no | Must be a distinct always-on administrative domain. |
| Witness | yes | yes | A phone may host a witness client, but not consensus roles. |
| Miner | yes | yes | A phone may mine; mining does not grant consensus authority. |

Forbidden combinations keep powers separate:
- a validator may not also be the independent anchor that attests its own segment;
- an anchor may not be a block producer or a validator;
- an anchor may not also be a witness;
- an operator identity may not hold producer and validator duties for the same round.

`validateRoleAssignment` enforces platform capability and forbidden role pairs.
`assertConflictFreeDuties` enforces the per-round and self-attestation rules.
Piece 20's opt-in election includes the elected producer in the consensus
validator roster. That existing consensus behaviour is unchanged. Piece 21's
stricter independent-duty separation is an opt-in policy layer; enabling it would
need an owner decision that reconciles this rule with Piece 20's roster rule.

### Anchor trust tiers

`node/role-trust-model.js` defines three tiers:

| Tier | Quorum member? | Max share of anchor quorum | Max share of configured anchor seats |
| --- | --- | --- | --- |
| `independent-operator` | yes | 100% | 100% |
| `shared-hosting-operator` | no | 0% | 3333 bps (one third) |
| `self-hosted-single-machine` | no | 0% | 2500 bps (one quarter) |

Only `independent-operator` anchors count toward anchor quorum or verification
duties. Shared hosting and self-hosted single-machine anchors are allowed only
as non-quorum observers/backups. `selectAnchorQuorum` refuses a request that
cannot meet its threshold with independent anchors, with
`ASSIGNMENT_TIER_NOT_QUORUM`.

## B. Join and exclusion rules

`node/participant-registry.js` is the pure registration policy module. Its
policy normalizer defaults `enabled: false`. `normalizeParticipantPolicy` rejects
malformed configuration with `PARTICIPANT_POLICY_INVALID`; a future wiring must
call it before Genesis, key loading, or storage work. Validation requires a
pre-Genesis context and fails with `PARTICIPANT_PRE_GENESIS_REQUIRED` otherwise.

### Join requirements

A validator, anchor, witness, miner, or producer registration must provide:
- `participantId` and `operatorId` identities (bounded identifiers);
- a single network role and a platform that allows that role;
- an anchor trust tier for an anchor, and no tier claim for other roles;
- a supported protocol version;
- a public key and a valid signature over the canonical join challenge
  `SNN-P21-JOIN-CHALLENGE-v1|chainId|participantId|operatorId|role|publicKey|protocolVersion`;
- validator stake at or above the configured minimum, or anchor/witness bond at
  or above the configured minimum;
- a bounded source label.

The registry refuses duplicate participant IDs or public keys, operator/source
caps, and total-cap overflow. Refusal codes are stable:
`PARTICIPANT_IDENTITY_MISSING`, `PARTICIPANT_IDENTITY_INVALID`,
`PARTICIPANT_IDENTITY_DUPLICATE`, `PARTICIPANT_KEY_INVALID`,
`PARTICIPANT_KEY_CONTROL_UNVERIFIED`, `PARTICIPANT_CHALLENGE_MISMATCH`,
`PARTICIPANT_ROLE_INVALID`, `PARTICIPANT_PLATFORM_UNSUPPORTED`,
`PARTICIPANT_TRUST_TIER_INVALID`,
`PARTICIPANT_PROTOCOL_VERSION_UNSUPPORTED`, `PARTICIPANT_STAKE_INVALID`,
`PARTICIPANT_STAKE_INSUFFICIENT`, `PARTICIPANT_BOND_INVALID`,
`PARTICIPANT_BOND_INSUFFICIENT`, `PARTICIPANT_SOURCE_INVALID`,
`PARTICIPANT_OPERATOR_CAP`, `PARTICIPANT_SOURCE_CAP`,
`PARTICIPANT_TOTAL_CAP`, and `PARTICIPANT_POLICY_DISABLED`.

### Exclusion, suspension, and re-admission

- Banned peer: excluded indefinitely. Re-enrollment returns
  `PARTICIPANT_BANNED`. Readmission requires explicit owner approval; missing
  approval returns `PARTICIPANT_BANNED`.
- Evidence-flagged peer: excluded. Readmission requires a cleared-evidence
  decision and a non-empty reference; otherwise returns
  `PARTICIPANT_EVIDENCE_FLAGGED` or `PARTICIPANT_EVIDENCE_MISSING`.
- Conflicting-key/equivocation evidence: excluded with
  `PARTICIPANT_EQUIVOCATION_EVIDENCE`. Re-admission on that identity/key is
  refused; a new identity and key require a separate owner-approved process.
- Prolonged outage: after the configured missed-round threshold, the record is
  suspended with `PARTICIPANT_OUTAGE_SUSPENDED`. Recovery before the configured
  cooldown returns `PARTICIPANT_OUTAGE_RECOVERY_PENDING`; recovery at or after
  the cooldown returns the same active record deterministically.
- Missing evidence on an evidence/equivocation/ban exclusion returns
  `PARTICIPANT_EVIDENCE_MISSING`; unknown records return
  `PARTICIPANT_NOT_FOUND`.

## C. Outage and attack protection

A down or slow validator/anchor is omitted from the committed duty assignment.
Its record is listed in the assignment's `excluded` list with
`ASSIGNMENT_INACTIVE_PARTICIPANT`. If there are not enough distinct eligible
parties, assignment refuses with `ASSIGNMENT_INSUFFICIENT_ELIGIBLE`; it never
lowers the quorum floor, silently substitutes a party, or assigns one party twice
to fill slots. When the party recovers, the registry returns it to active state
and the next committed round includes it again. No timeout transfers identity,
stake, or signing authority.

Identity flooding is bounded by:
- per-operator join cap (`PARTICIPANT_OPERATOR_CAP`);
- per-source join cap (`PARTICIPANT_SOURCE_CAP`);
- assignment cap of one duty per operator per round by default
  (`ASSIGNMENT_OPERATOR_CAP`);
- duplicate operator refusal for anchor quorum (`ASSIGNMENT_OPERATOR_DUPLICATE`).

Honest limitation: `operatorId` is a declared identity, not cryptographic proof
that two parties are independent. Identity-based caps cannot prove independence
without real operator attestations and independent key custody.

## D. Fair verification assignment

`node/verification-assignment.js` assigns verification duties for validators and
anchor attestation duties for independent anchors from committed chain data. It
does not add a second randomness source. It calls `deriveElectionRandomness` from
`chain/hybrid-elections.js` (`SNN-HYBRID-ELECTION-RANDOMNESS-v1`) using the
committed parent block and a deterministic commitment to the eligible duty
roster. Draw tie-breaks use the same seed and the existing election draw domain.

Rules:
- the same `(chainId, genesisHash, height, round, parent, roster, history)` gives
  the same seed, assignments, and `assignmentDigest` on every node;
- a different height, round, parent, roster, or history gives a different seed or
  digest; an old assignment cannot be replayed (`ASSIGNMENT_ROUND_MISMATCH` or
  `ASSIGNMENT_DIGEST_MISMATCH`);
- each round has a fresh seed; the same round cannot be rebound to another
  assignment;
- the caller commits the duty history per window. The assignment picks the
  least-assigned eligible participant first with seeded tie-breaks, so each
  participant gets a balanced share over the window (max-min <= 1 in the test);
- a party cannot choose its own easy work and is filtered out when it owns the
  producer or segment operator identity; if no eligible party remains the result
  refuses with `ASSIGNMENT_CONFLICT_OF_INTEREST`;
- `ASSIGNMENT_NO_DUTIES`, `ASSIGNMENT_CONFIG_INVALID`, `ASSIGNMENT_ROSTER_INVALID`,
  `ASSIGNMENT_RANDOMNESS_UNAVAILABLE`, `ASSIGNMENT_RANDOMNESS_MISMATCH`, and
  `ASSIGNMENT_TIER_NOT_QUORUM` cover the remaining refusals.

## E. Conflict-of-interest rules

`assertConflictFreeDuties` and `validateRoleAssignment` refuse:
- the same operator identity holding producer and validator duties in one round;
- the same operator identity holding producer and anchor roles/duties;
- the same operator identity holding validator and anchor roles/duties;
- an anchor attesting a block or segment owned by its own operator identity;
- anchor and witness powers in one operator identity.

`assignVerificationDuties` takes `producerOperatorId` and
`segmentOwnerOperatorId`, filters those operators from duty selection, and fails
closed with `ASSIGNMENT_CONFLICT_OF_INTEREST` when only a conflicting party is
available.

## F. Transparent sustainable funding design

This is a design only. It sets no Mainnet economics, no fee, no ratio, no
emission, and no activation.

- **Source of funds:** a future funding design should use only transparent
  protocol sources approved by the owner, such as a bounded share of transaction
  fees, an explicitly authorized reward allocation, or owner-approved treasury
  contributions. It must not use hidden issuance or discretionary balances.
- **Recorded on chain:** each eligible duty should have a signed duty receipt
  bound to chain ID, Genesis hash, participant public key, operator identity,
  role, height, round, assignment digest, and the committed performance/outage
  evidence. Payout claims should reference those receipts and a deterministic
  rewards ledger root. No payment should be made from an unrecorded off-chain
  promise.
- **Audit:** every reward entry should be recomputable from committed chain data
  and published code. A public challenge window should let any node refute a
  duplicate, conflicting, or ineligible claim. Independent audits should cover
  the reward ledger, duty receipts, and operator caps before value-bearing use.
- **Limits on treasury/issuer discretion:** no discretionary mint, no unilateral
  fee change, no retroactive eligibility change, and no payment to suspended or
  excluded identities. Any change to funding rules should require the same
  explicit owner approval and activation gate as a protocol change. Caps and
  totals should be fixed in committed configuration, not chosen per payout.
- **Owner decisions required before any coin is minted or fee changed:** decide
  the funding source mix, whether fees or rewards are enabled, all amounts and
  ratios, payout period, claim window, minimum participation, audit/accounting
  method, treasury custody and signer policy, conflict rules for treasury
  operators, and an explicit activation schedule. None of those values are set
  by this piece.

## Relationship to Piece 20 and PR #665

Piece 20 (`chain/hybrid-elections.js`, `docs/security/piece20-hybrid-elections.md`)
remains the single authoritative election randomness source. Piece 21 reuses its
`SNN-HYBRID-ELECTION-RANDOMNESS-v1` derivation and adds no second randomness
source. PR #665 was closed because its election work duplicated merged Piece 20;
its remaining non-election flake/test pieces are carried in a small separate
follow-up PR.

## Owner approval and activation boundary

Before any rule here is enabled on a network, the owner must approve: the role
and platform matrix, forbidden combinations, anchor trust-tier policy and seat
caps, join stake/bond values, protocol version, operator/source/total caps,
outage thresholds and recovery cooldown, assignment window and per-operator cap,
duty history commitment, exclusion/re-admission policy, operator attestation
requirements, and the funding design above. Genesis, consensus defaults, fee
ratios, exposure, signing, and Mainnet activation remain unchanged.

## Regression risk

Default behaviour is unchanged because the modules are isolated and the policy
flag defaults OFF. If enabled later, the main risks are declared operator
identities not proving independence, shared-hosting collusion, lack of real
operator attestations, anchor tier misclassification, and the need to reconcile
the stricter producer/validator separation with Piece 20's elected roster.
Public hash randomness still has the parent-block grinding limit documented in
Piece 20.
