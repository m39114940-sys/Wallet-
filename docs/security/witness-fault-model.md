# Witness fault-scenario model (4+4, separate 3-of-4)

## Purpose and boundary

This model exhaustively enumerates a finite, explicit fault space for the approved hybrid Witness shape: four fixed authorities and four network-selected authorities, requiring an independent 3-of-4 quorum from each group. It is an analysis/test primitive, not a production authorization mechanism, committee selector, identity oracle, or proof that operators are independent.

It does not claim to enumerate every real-world event. Network partitions, software supply-chain compromise, coercion, legal compulsion, human error, beacon manipulation, cryptographic breaks, and unknown implementation defects must be represented by a threat model or additional fault dimensions before they can be analyzed.

## State model

Each control domain is assigned exactly one state:

- HONEST_ONLINE: honest and able to respond;
- HONEST_OFFLINE: honest but unavailable;
- BYZANTINE: compromised and potentially colluding.

The model groups authorities sharing a controlDomainId into one failure/compromise domain. Eight different keys or authority IDs do not provide eight independent operators if several are controlled by the same organization, cloud account, network, signing service, or administrator.

For D distinct control domains, the model enumerates all 3^D assignments. With eight independent domains, this is 6,561 scenarios. If domains are shared across the fixed and network committees, correlated compromise becomes visible.

## Safety and liveness predicates

- Authorization forgeable in this model: at least three Byzantine authorities exist in the fixed group AND at least three in the network group.
- Honest quorum available: at least three honest-online authorities exist in the fixed group AND at least three in the network group.
- Liveness unavailable: the honest-quorum predicate is false.

The two groups are never pooled into a single 6-of-8 count. A 4+2 or 2+4 split cannot satisfy the protocol.

## Interpretation

With eight genuinely independent control domains, an attacker must compromise at least three domains in each committee to forge both quorums. In the 6,561-assignment baseline, 81 assignments meet that modeled forgery condition; all 81 are also liveness-unavailable under the conservative rule that Byzantine authorities do not count as honest responders. There are 6,480 liveness-unavailable assignments in total, so the overlap is 81, not an additional disjoint category. The remaining 81 assignments are both non-forgeable and live. These are combinatorial model counts, not probabilities or forecasts. This is not a guarantee if control domains are misclassified: a single shared provider or operator controlling three members in both groups can collapse the intended independence.

The model is conservative about liveness: Byzantine authorities are not counted as honest responders, even if they happen to respond. It does not predict whether a malicious authority will withhold, equivocate, or sign selectively in a particular run; it enumerates the capability envelope.

## Required follow-on defenses

1. Verify operator, beneficial ownership, administrative control, hosting, network, HSM/KMS, and recovery-path independence using auditable evidence.
2. Keep node consensus-rule validation independent of Witness signatures; Witness cannot authorize an invalid block or transaction.
3. Bind every receipt to the same immutable operation digest, chain, signer instance, generation, and fence epoch.
4. Persist INTENT before key invocation and RESULT after it; reconcile unknown outcomes without repeating a non-idempotent key operation.
5. Fail closed on missing, stale, conflicting, or unverifiable registry/beacon/checkpoint data.
6. Test partitions, withholding, equivocation, rollback, stale leader/fence, compromised dependencies, and correlated control domains separately.

## Non-goals

No fixed-seat term, rotation interval, identity-verification policy, beacon primitive, emergency replacement rule, or governance threshold is selected here. No Genesis, consensus, mining, Testnet, Mainnet, signer activation, or funds behavior is changed.
