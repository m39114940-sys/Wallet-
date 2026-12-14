# Validator Committee Selection Reference v1

**Status:** deterministic reference algorithm only; not consensus-integrated and not production randomness.

## Purpose

This module defines a reproducible way to choose a committee from a finalized eligibility snapshot while reducing one obvious concentration risk: multiple validator keys controlled by the same independently verified operator group must not occupy multiple seats in the same committee.

It uses SHA-256 with domain separation and rejection sampling. Rejection sampling avoids the modulo bias introduced by reducing a uniformly distributed 256-bit value modulo a bound when the bound does not divide 2^256.

## Inputs and trust boundaries

The caller supplies:

- a finalized public beacon output (32-byte lowercase hex);
- the hash of a finalized, consensus-committed eligibility snapshot;
- validator IDs and operator-group commitments from that snapshot;
- the requested committee size.

The helper validates syntax, duplicate validator IDs, canonical member ordering, non-zero group commitments, and the number of distinct groups. It cannot prove any of the following:

1. The beacon output was generated fairly, finalized, and could not be selectively withheld.
2. The eligibility snapshot is actually committed by the active consensus state.
3. An operator-group commitment corresponds to a real independent operator.
4. A single operator cannot obtain multiple different group commitments.
5. The caller has not omitted eligible candidates or supplied a stale snapshot.

These are consensus and network-admission obligations, not properties that can be inferred from a hash-shaped string. In particular, a non-zero commitment is not proof of independence.

## Selection procedure

1. Validate exact input schemas and reject duplicate validator IDs.
2. Sort using ASCII code-unit ordering, not locale-sensitive collation.
3. Group members by operator-group commitment.
4. Reject if fewer distinct operator groups exist than requested seats.
5. For each seat, derive a domain-separated SHA-256 stream from the finalized beacon output, snapshot hash, draw index, and rejection counter.
6. Use rejection sampling to select one remaining operator group uniformly.
7. Select one validator uniformly within that group using a separate domain.
8. Return the selected members and a deterministic transcript digest.

The selected committee contains at most one member from each supplied operator group. Groups have equal selection probability; stake and reputation do not increase a group's draw probability. Reputation should be an eligibility gate, not a way to buy more lottery tickets.

## Threat model and required upstream controls

| Threat | Required control outside this helper |
|---|---|
| Beacon grinding | Distributed commit/reveal or threshold beacon with anti-withholding and finality rules |
| Beacon withholding | Deterministic timeout/fallback that cannot be chosen by one party; no silent reroll |
| Candidate grinding | Snapshot cutoff, finalized registration, delayed eligibility changes |
| Sybil operators | Independently verifiable operator-control evidence and admission policy |
| Group-commitment splitting | Consensus-verified group registry, conflict proofs, appeal process |
| Censorship of candidates | Public P2P gossip, inclusion rules, auditable snapshot construction |
| Stale registry | Snapshot height/hash and policy version committed in consensus |
| Committee capture | Minimum independent-group count, concentration limits, repeated-round analysis |
| Network partition | Explicit safety/liveness policy; never lower quorum automatically |

## Important limitations

- This does not generate randomness. SHA-256 deterministically expands the supplied seed; if the seed is biased, the committee can be biased.
- It does not implement VRF, threshold BLS, distributed key generation, or a beacon.
- It does not establish Sybil resistance or real-world independence.
- It does not alter validator weights, the existing strictly-greater-than-two-thirds quorum, Witness 3-of-4 policy, block proposer rules, Genesis, Testnet, or Mainnet.
- It does not authorize signatures. The result must be checked against the consensus-pinned snapshot and policy before use.
- If there are too few distinct verified operator groups, it fails closed. It must not duplicate groups or silently shrink the committee.

## Required verification before any consensus use

- Independent implementations produce byte-identical committees and transcript hashes.
- Published test vectors cover boundary sizes, group multiplicity, all input permutations, and rejection-sampling boundaries.
- A formal review validates the sampling distribution and domain separation.
- Beacon bias, withholding, and snapshot-grinding simulations pass.
- The operator-group registry has a separately reviewed Sybil-resistance and appeal design.
- Consensus commits the snapshot hash, beacon round/output, policy version, committee result, and transition epoch.
- Witness signer integration enforces the selected committee at both INTENT and RESULT; no caller-supplied committee can bypass it.

**Release gate:** keep this helper reference-only until the beacon, operator identity evidence, consensus snapshot, and signer integration are independently reviewed and tested.
