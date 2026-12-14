# Validator Trust / Stake / Rewards — Consensus Integration Plan
**Status:** implementation plan only; no consensus or Genesis change is authorized here.  
**Applies to:** future versioned SmartNode state transition, after the reference models are reviewed.

## 1. Existing consensus facts discovered

The current chain implementation is materially smaller than the new reference models:

- `genesisState()` currently creates `{ ledger, stakes: Map<publicKey, bigint>, jailed: Set<publicKey> }`.
- `cloneState()` copies only the ledger, stake map, jailed set, and optional EVM accounts.
- `applyBlockBody()` validates and applies double-sign evidence, subtracts the legacy `SLASH_PERCENT = 5n` from the validator's stake, and adds the public key to `jailed`.
- `validatorWeights()` excludes jailed keys and caps the remaining stake weights.
- `validatorRootV2()` commits only each validator public key, stake amount, and jailed boolean. It does not commit reputation, operator identity, bond positions, appeal cases, rewards, or policy versions.
- V2 state roots are opt-in and must remain byte-for-byte stable for existing chains.

Therefore the reference modules in PR #255 must not simply be imported into `chain/core.js`. Doing so without a new state commitment and block format would create consensus state that is not fully committed or replayable.

## 2. Required versioned state schema

Introduce a separately reviewed V3 schema, preserving all V1/V2 decoding and hashes:

- `validatorRegistry`: validator public key, stable validator ID, operator/controller ID, lifecycle state, signer instance/fence epoch, trust tier, admission policy version.
- `stakePositions`: unique bond ID, owner, validator ID, integer micro-SNN amount, activation epoch, unbond epochs, slash locks, and evidence references.
- `validatorEvidence`: canonical evidence IDs, evidence digests, affected validator, offense class, policy version, and finalized status.
- `slashCases`: case ID, immutable evidence digest, slash policy, case state, and settlement receipt.
- `appeals`: appeal ID, case binding, reviewer panel, verified independence proofs, finalized votes, and outcome.
- `reputationSnapshots`: policy version, finalized window boundaries, per-dimension integer numerators/denominators, score, trust tier, and eligibility gates.
- `rewardPools` / `rewardClaims`: epoch pool, policy hash, duty receipts, deterministic allocations, unique claim keys, paid markers, and maturity/evidence holds.
- `policyGovernance`: policy ID/hash, approval certificate, proposal sequence, and future activation epoch.
- `securityReserve`: only if separately approved, with a dedicated balance, spend proposals, multisig approvals, and timelock state.

No field may be held only in a local cache or API database if it changes eligibility, stake, penalties, or balances.

## 3. V3 state-root commitment

A V3 root must use new domain separators and canonical sorting for every component. At minimum it commits to:
1. existing ledger root;
2. validator registry and operator-control mapping;
3. stake positions and delegation records;
4. jailed/restricted/exiting status and pending slash locks;
5. evidence and appeal state, including finalized outcomes;
6. reputation snapshots and policy hashes;
7. reward pools, claim replay markers, and balances;
8. governance policy activation and migration state;
9. EVM root.

All amounts are canonical integer micro-SNN strings or checked BigInts. All IDs and byte strings have strict schemas. Duplicate IDs, unknown fields, missing component roots, unsafe integers, and non-canonical serialization fail closed.

Do not change V1/V2 root functions or existing block hashes. V3 requires explicit Genesis opt-in and a tested, deterministic migration boundary. A V3 chain must reject blocks that omit required V3 fields even when those fields are empty.

## 4. Block transition ordering

After the block's commit certificate is verified, every node must execute the same ordered transition:

1. Validate canonical block schema, parent, hashes, evidence roots, and V3 policy version.
2. Verify objective cryptographic evidence against the pre-block validator key and duty context.
3. Create immutable slash cases and lock only the affected validator positions; do not burn stake before the approved adjudication rule permits it.
4. Apply finalized appeal votes from an independently verified reviewer set. An appeal never restores signing automatically.
5. Apply governance policy changes only at their approved future activation epoch.
6. Apply stake deposits, delegation, unbond requests, and releases using the predeclared epoch rules.
7. Derive duty outcomes from finalized protocol records; compute reputation using a fixed observation window and the policy active when duties were assigned.
8. Calculate reward allocations from finalized eligible duties; mature claims only after the evidence window closes and related holds clear.
9. Atomically settle reward claims and account balances; update treasury, burn, validator pool, and reserve only under the activated policy.
10. Recompute all component roots and require exact V3 state-root equality.

The ordering must avoid circularity: a block cannot use a reputation increase created by its own not-yet-finalized duties to gain authority inside that same block.

## 5. Legacy 5% Testnet slash migration

The current chain has a legacy fixed 5% double-sign slash and jail behavior. Do not silently replace it with the reference slash calculator.

Before migration:
- inventory every chain configuration that uses the legacy behavior;
- freeze the exact activation height and new policy hash in a governance-approved upgrade;
- specify how already-jailed validators, previously slashed balances, pending evidence, and exits are represented;
- prove replay from genesis produces the same pre-upgrade V2 state root;
- prove every node applies the same first V3 transition;
- preserve old Testnet behavior for chains that do not opt into V3.

The old 5% rule is not a Mainnet economic decision.

## 6. Required acceptance suite

- V1 and V2 historical block replay and state-root vectors remain unchanged.
- Two independent nodes replay identical V3 histories to byte-identical component roots.
- Every state field affecting committee eligibility or funds is committed in the root.
- Duplicate bond IDs, evidence IDs, case IDs, appeals, duties, and claims cannot be applied twice.
- Validator/operator identity cannot be split across keys or wallets to bypass concentration limits.
- Reputation never multiplies stake or quorum weight.
- A proven fault freezes the correct validator positions; operational downtime alone never burns stake.
- An appeal binds to the exact evidence digest and policy version; reviewers are distinct, independently verified operators with conflict checks.
- No jailed validator signs until every case is settled and signer fencing/security re-admission passes.
- Unbonding cannot release while evidence, appeal, or safety-halt holds exist.
- Reward claims and balance credits are one atomic transition.
- Fee and reserve accounting conserves every micro-unit and cannot double count the same fee.
- Restore from an older snapshot cannot erase a slash, appeal, paid claim, or policy activation.
- Multi-host tests prove independent operators, key custody, backup domains, and anti-rollback witnesses; CI containers on one host do not qualify.

## 7. Explicit non-goals for this PR

This PR does not:
- alter `chain/core.js`, existing Testnet behavior, V1/V2 roots, or Genesis;
- select minimum bond, unbonding duration, slash percentages, reward emissions, or fee splits for Mainnet;
- activate the proposed 15,000,000 SNN reserve;
- prove the reviewer independence booleans or hashes by itself;
- provide production storage, delegation, reward balances, governance, or anti-rollback infrastructure.

**Gate:** do not begin the V3 consensus implementation until the current reference PR passes exact-head CI, the owner approves the migration principles, and the security review accepts the state-root and replay design.
