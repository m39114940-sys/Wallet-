# Anti-Sybil, VRF and adversarial network protection — implementation slice

Status: isolated reference implementation and tests on a review branch. Not wired into consensus, peer admission, mining, or production validator authorization.

## Implemented in this slice

- Committee input validation now inspects own property descriptors before reading candidate/group/score fields. Accessor-backed records are rejected without invoking getters.
- Sparse arrays and accessor-backed array entries are rejected.
- Added `node/verified-committee-randomness.js`: verifies the repository's RFC 9381 VRF proof against a domain-separated input containing chain ID, committee purpose, epoch and a candidate-set commitment.
- A 32-byte assignment seed is returned only after proof verification.
- Added adversarial tests for getters, sparse arrays, malformed proofs and cross-chain/cross-purpose/cross-epoch/candidate-set replay.

## Mandatory integration contract

1. Consensus must commit the exact candidate-set snapshot (membership, eligibility and score inputs) to durable state before the VRF proof/output is revealed.
2. The VRF public key must be authorized for that validator and epoch by the membership layer. A caller-supplied arbitrary public key is not authorization.
3. Consensus must verify the commitment is finalized and unique for the epoch before calling `verifyCommitteeRandomness`.
4. The returned seed may then be passed to `buildValidatorCommittees`.
5. Assignment, proof, candidate commitment and selected committees must be included in auditable consensus evidence.

## Important remaining attacks

- A single VRF operator can withhold an unfavorable output. Production needs a threshold beacon / multi-party randomness protocol with publicly verifiable contributions, anti-withholding penalties and deterministic recovery.
- Candidate-set commitment prevents last-look edits only if commitment finality is enforced by consensus. It does not prevent Sybil identities in the candidate set.
- Anti-Sybil membership still requires a reviewed privacy-preserving enrollment credential with epoch-scoped nullifiers, revocation and appeal. Neither IP address nor device fingerprint is a uniqueness proof.
- The current VRF implementation uses variable-time BigInt arithmetic. Do not use its proving path for production secret keys; use a hardened audited implementation.
- No durable vote replay store, rate limiter integration, peer diversity enforcement, threshold-beacon, anonymous credential, or slashing path is implemented by this slice.

## Safety

No Genesis, consensus rules, validator set, Witness 3-of-4 authorities, mining activation, wallet keys or Mainnet settings are changed. This PR must remain draft until full CI and adversarial integration review pass.
