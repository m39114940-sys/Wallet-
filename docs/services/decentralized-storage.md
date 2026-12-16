# Decentralized Storage — Service Protocol

**Status:** Proposed only. No production storage network or storage-proof protocol is implemented.

## Storage contract
A signed, versioned contract binds opaque object/manifest IDs, ciphertext byte count, coding parameters, retention start/end, grace period, redundancy threshold, price schedule, payment asset, challenge frequency/deadline, retrieval terms, repair rules, early deletion, and expiry behavior.

## Placement and durability
Select providers from a verifiable, diversity-aware candidate set. Distinguish independent operators from independent keys; multiple identities controlled by one operator do not establish decentralization. Choose replication or erasure coding only after durability, repair, bandwidth, and cost analysis. Client verifies retrieved chunk hashes and authenticated decryption.

## Proof-of-storage requirements
Challenge must bind contract, epoch, object commitment, unpredictable nonce, and provider identity. Verification must use canonical contract state. A single possession proof does not prove continuous availability, geographic diversity, or future retrievability. Use reviewed cryptographic constructions; do not invent custom proof primitives.

## Repair and expiry
Detect missing/corrupt chunks, repair from verified surviving data before redundancy falls below the contract threshold, and emit signed repair receipts. At expiry, allow a documented grace period for renewal/retrieval, then permit deletion under the contract. Public state should not reveal filenames or sensitive descriptions.

## Pricing and accounting
Candidate quote: encrypted bytes × duration × redundancy factor × market rate + egress + retrieval + proof cost. This is illustrative only. Quotes disclose units, asset/currency, duration, bandwidth, redundancy, taxes where applicable, and expiry. Metering uses deterministic integer arithmetic and signed receipts; self-reported bytes or uptime are insufficient for payment.

No stake, slashing, reward, reserve, fee, or burn parameter is approved. No SNN issuance or transfer may be based on this proposal.

## Threat model and tests
Test colluding providers, Sybil identities, concentration, withholding, corrupt chunks, replay, reorg, stale contracts, challenge grinding, malicious manifests, oversized objects, resource exhaustion, partitions, churn, repair failure, and retrieval correctness. Bound memory, disk, bandwidth, and CPU. Require multi-operator simulation and independent cryptographic review.

## Release gates
Formal proof design review, durability/retrieval targets, repair simulations, provider-diversity evidence, privacy review, economic approval, Testnet pilot with no sensitive data, and explicit owner approval.