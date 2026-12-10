# Proposal Signing Anti-Equivocation Gap

Status: confirmed source-level finding; documentation only. No consensus behavior was changed by this assessment.

## Finding

The current durable consensus journal records validator prevote and precommit intent before the corresponding signature is requested, but the local proposal path does not show an equivalent durable reservation.

In `chain/consensus.js`, `Consensus.propose()`:

1. marks the round in the in-memory `this.proposed` set;
2. selects a valid locked block or assembles a new block;
3. calls `signValidatorMessage(... proposalMessage(chainId, height, round, polkaRound, block.hash) ...)`;
4. publishes the proposal after signature verification.

The proposal path does not call a durable `recordProposalIntent` operation before signing. The in-memory `proposed` set is not a restart-persistent anti-equivocation record.

The comment in the method correctly treats an ambiguous signer timeout as unsafe within the running process: it keeps the round marked as proposed so a different block is not assembled in that round. That protection does not by itself survive process restart. If the signer completed a proposal signature but the response was lost, a restart can lose the in-memory round marker. The local vote journal does not reserve proposal targets.

## Impact

A validator process restart after an ambiguous proposal-signing outcome may allow a different proposal target to be signed for the same chain, height, and round, unless another independently enforced layer prevents it.

The current generic external signer interface does not document or enforce a proposal anti-equivocation policy. Signature verification only proves that the configured key signed the exact message; it does not prove that the key never signed a conflicting proposal.

This finding is separate from the broader privileged host rollback gap. A durable local proposal journal would address ordinary restart/ambiguous-response cases, but would still not protect against an attacker who can roll back both chain data and the journal. The external protected signing boundary remains necessary for the stronger threat model.

## Required correction before validator production use

1. Add a durable proposal-intent record keyed by chain ID, validator identity, height, and round, binding the exact canonical proposal message context, including `polkaRound` and block hash.
2. Persist the intent atomically and durably before calling the signer.
3. Permit only an identical retry for an already reserved tuple; reject any different proposal target or conflicting proposal context.
4. On restart, load the intent and either safely retry the identical message or quarantine/require recovery review if signer outcome cannot be reconciled. Never assemble and sign a different proposal for that tuple.
5. Ensure proposal intent is retained across height transitions and recovery according to a reviewed pruning policy; do not discard it merely because the node advanced locally.
6. Add fault-injection tests for crashes before persistence, after persistence but before signing, during signing, after signer completion but before response, after signature receipt but before gossip, and after gossip.
7. Add tests for identical retry, conflicting block hash, conflicting `polkaRound`, concurrent proposal requests, process restart, and local journal corruption.
8. Extend the real protected signer contract so proposal signatures and votes are covered by the same rollback-resistant anti-equivocation reservation.

## Acceptance criteria

- No proposal signature is requested until its intent is durably reserved.
- A repeated request for the same tuple and identical message is idempotent.
- A different message for the same tuple is rejected before private-key use.
- A crash or ambiguous timeout cannot cause a second target to be signed after restart.
- Tests prove the behavior using the real signer adapter; hardware/remote rollback guarantees are tested separately against the selected protected boundary.

## Decision

Treat proposal anti-equivocation as a **high-priority consensus safety blocker**. Do not enable production validator signing until this gap is corrected, tested, and independently reviewed. This document does not implement the correction and does not authorize a Mainnet or Genesis change.
