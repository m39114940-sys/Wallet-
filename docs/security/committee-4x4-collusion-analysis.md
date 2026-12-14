# Four-plus-four validator collusion analysis

## Scope

This is a threat-model and test artifact, not a new committee-selection protocol. The current chain does not yet assign canonical fixed-operator and community-operator groups, and an operator key alone cannot prove that two operators are independent.

## Current quorum arithmetic

The existing consensus commit rule is strictly greater than two-thirds of total voting weight.

Under an illustrative eight-validator set with equal voting weight, four fixed validators alone have 4/8 and cannot commit; four community validators alone also cannot commit. Five of eight still cannot commit. Six of eight can commit. Therefore a four-member bloc needs at least two votes from the other four to finalize a block.

This does not establish safety if voting weights are unequal, if the group labels are unverified, or if one real operator controls multiple keys. The current state does not yet prove fixed/community independence.

## Important configuration incompatibility

The existing default per-validator weight cap is 10%. The cap algorithm requires validatorCount × capBps >= 10000. Exactly eight validators cannot satisfy an individual 10% cap because 8 × 1000 < 10000. At least ten validators are required for that cap. The new regression test records this constraint; do not silently weaken the cap or assume eight members can use it.

## Adversarial cases required before production

1. Four fixed validators collude and withhold signatures: liveness should stop safely; no minority finalization.
2. Four community validators collude: same safety expectation.
3. Four fixed plus two community validators collude: this reaches six of eight equal weights and can pass the current >2/3 rule. Governance must explicitly accept or mitigate this trust assumption.
4. One operator controls multiple nominal community keys: group diversity checks must count the canonical operator group, not validator keys.
5. One operator controls fixed and community infrastructure: labels must not create false independence.
6. Stake concentration attempts to dominate quorum: validate per-validator and per-operator caps against canonical, consensus-verified group attestations.
7. Group proof expiry, revocation, key rotation, and conflicting attestations: committee assignment must fail closed and be deterministic.
8. Network partition and unavailable signers: preserve safety by halting rather than lowering quorum.

## Required design decisions

- Define what qualifies as an independent operator and what evidence source can attest it.
- Define attestation issuer trust, signer uniqueness, expiry, revocation, appeals, and policy version.
- Define whether the committee is fixed at epoch start or sampled per height, and the exact VRF/randomness protocol.
- Define operator-level weight caps and the minimum active validator count.
- Preserve the current >2/3 quorum unless a separately versioned governance decision changes it.

## Non-claims

The current deterministic proposer hash over public height/round is predictable and is not verifiable random-function output. These tests do not establish Sybil resistance, operator independence, fairness of committee sampling, or liveness under every partition.