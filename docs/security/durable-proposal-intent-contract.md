# Durable Proposal Intent and Retry Contract

**Status:** design-only contract; no runtime implementation  
**Baseline reviewed:** `main` at `01ef71a36001275e879b660eb71e324ea99424f0`  
**Related work:** anti-rollback signer gate contract and current-state gap assessment  
**Security objective:** after a validator may have requested a proposal signature, it must never assemble or sign a different proposal for the same chain/validator/height/round slot.

## 1. Current behavior and gap

The current `Consensus.propose()` adds the round to the in-memory `proposed` set before assembling/signing. It intentionally leaves the round marked after a signing failure because a timeout or lost response has an unknown outcome. This prevents a same-process retry from signing a different proposal.

However, `proposed` is reset when the process reconstructs the per-height consensus state. The local `ConsensusSafetyStore` durably records prevote/precommit targets and locks, but not proposal intents. A restart therefore does not recover the exact proposal request or prove whether a proposal signature might already have been produced in that round.

This contract closes that specific gap at the design level. It does not solve coordinated rollback of both local chain and local journal; an external freshness witness remains a separate requirement.

## 2. Slot identity and payload commitment

A proposal slot is uniquely identified by:

- chain ID and network/protocol domain;
- validator identity;
- key epoch (when the validator key registry is activated);
- height;
- round;
- operation = `proposal`.

The reserved payload must bind, at minimum:

- exact canonical proposal message bytes;
- block hash;
- polka round;
- canonical block bytes or a durable immutable reference whose content hash is verified on recovery;
- complete polka certificate bytes when `polkaRound >= 0`;
- protocol version and cryptographic suite;
- deterministic request ID derived from the complete canonical request.

The reservation must bind the entire proposal, not merely the block hash. A proposal with the same block hash but a different polka round or certificate is not automatically an identical retry. Canonicalization must be specified and versioned; ordinary JSON serialization without a canonical schema is insufficient.

## 3. Required durable state

The validator's durable anti-equivocation state must add a proposal-intent collection indexed by height and round. Each record contains:

- slot identity and canonical request ID;
- canonical proposal message and payload commitment;
- enough immutable proposal data to reconstruct and re-validate the exact proposal after restart;
- state: `RESERVED`, `SIGNED`, or `UNKNOWN_OUTCOME`;
- verified signature result, if durably available;
- signer identity/key epoch and cryptographic suite;
- creation/policy metadata required for later audit.

The record must be committed with crash-durable semantics before any private-key operation is invoked. The storage contract must include file and directory durability, corruption handling, locking, atomic update semantics, and recovery tests. A local journal reservation is not an external freshness proof.

If retaining the full proposal and polka in the journal is too expensive, an immutable content-addressed object store may be used only if the referenced bytes are durably committed first, hash-verified on every recovery, and protected by the same backup/restore rules. A dangling or missing reference blocks signing.

## 4. Required signing sequence

1. Determine the proposer and current height/round from verified chain and consensus state.
2. Assemble the candidate proposal and validate its block and polka locally.
3. Canonicalize the complete request and derive its slot, payload commitment, and request ID.
4. Check the durable journal:
   - no record: continue to reserve;
   - exact same request: reconcile/retry that exact request only;
   - different payload in the same slot: reject and quarantine the signer state.
5. Persist the complete proposal intent durably before calling the signer.
6. If external witness protection is available and activated, obtain and verify the fresh witness reservation certificate for this exact slot and payload. Without it, this local reservation only provides local crash consistency, not coordinated-rollback protection.
7. Invoke the signer with the exact canonical message and request ID.
8. Verify the returned signature locally against the validator identity and exact message.
9. Persist the signature and final `SIGNED` state durably before gossip.
10. Only after durable result persistence, publish the proposal and add it to the resend outbox.

No proposal may be gossiped based only on an in-memory signature result that has not been durably recorded.

## 5. Restart and retry semantics

On restart, before validator signing is enabled:

- load and validate the proposal-intent journal;
- compare its chain/validator identity and height with the replay-verified chain;
- reconcile all unresolved proposal records with the signer and, when activated, the witness freshness/quorum service;
- re-validate the stored block and polka under the validator set and chain state applicable to that height;
- never rebuild a different proposal for a slot that already has a reservation.

For an exact unresolved request, the signer must accept only the same request ID and byte-identical canonical message. If the signer can return the prior result, the node verifies and durably records it. If the outcome cannot be established, the node remains unable to sign a different proposal in that slot. It may advance to a later round only according to the consensus protocol and without erasing the earlier reservation.

A changed block, transaction list, timestamp, polka round, polka certificate, key epoch, suite, or canonical message is a conflicting payload, not a retry.

## 6. State machine and failure behavior

| State | Meaning | May sign a different payload in this slot? |
|---|---|---|
| UNRESERVED | No durable intent | Yes, after validation and durable reservation |
| RESERVED | Exact proposal intent durably recorded | No |
| SIGNING | Signer invocation may be in flight | No |
| UNKNOWN_OUTCOME | Timeout, crash, or lost response leaves result uncertain | No |
| SIGNED | Signature verified and result durably recorded | No |
| PUBLISHED | Durable signed proposal was gossiped | No |
| CONFLICT | A different payload was requested for this slot | No; quarantine |
| QUARANTINED | Journal, signer, or freshness state cannot be trusted | No |

All ambiguous outcomes fail closed. A timeout is not proof that no signature was produced. A process restart is not permission to assemble a replacement proposal. A local journal corruption or write/fsync/rename failure stops validator signing.

## 7. Interaction with existing vote and lock records

Proposal intents supplement, not replace, existing prevote/precommit intent records and durable lock/polka state.

- A restored lock continues to be re-proposed only from the exact verified durable lock data.
- The proposal-intent record must be consistent with that lock and its polka.
- Vote records remain independently bound to their own (height, round, type) slots.
- Advancing to a later round must not erase unresolved proposal reservations from earlier rounds at the same height.
- Advancing to a new height may retire prior-height proposal intents only after the corresponding block is durably committed and the journal's commit marker is durably advanced.

## 8. Required adversarial and crash tests

- Crash before proposal intent persistence: no signer invocation occurred; retry may assemble a proposal.
- Crash after intent persistence but before signer invocation: restart reuses the exact persisted request.
- Crash during signer invocation: restart reconciles the exact request; no different payload is allowed.
- Signer signs but response is lost: exact retry returns/reconciles the same request; no conflicting proposal.
- Crash after signature return but before local result persistence: restart treats outcome as unknown and reconciles exact request.
- Crash after result persistence but before gossip: restart safely republishes the exact signed proposal.
- Crash after gossip: restart may resend the exact proposal, never a replacement for the same slot.
- Mutate one field at a time (block, timestamp, transactions, polka round, polka signatures, chain ID, validator, height, round, key epoch, suite, request ID): reject.
- Concurrent calls from two tasks/processes for one slot with different payloads: exactly one reservation wins; all others reject.
- Restore old chain and old local journal together: local checks alone must not claim freshness; external witness must detect it once integrated.
- Corrupt, truncate, remove, or replace the journal or immutable proposal object: signing remains disabled.
- Reconfigure/rotate keys: historical reservations remain bound to the original key epoch and cannot be reset by rotation.

Instrument the signer in tests and prove that no private-key call occurs before durable reservation. Instrument crash points around every persistence and signer boundary.

## 9. Acceptance criteria

This work is not eligible for Testnet integration until:

- proposal intents are durably stored before signer invocation;
- recovery can reconstruct and verify the exact original proposal request;
- exact retries are idempotent across process restart and signer timeout;
- conflicting requests for a used slot are rejected across concurrent processes;
- uncertain outcomes never permit a different proposal in that slot;
- all crash-injection, restore, corruption, and concurrency tests pass on real durable storage;
- the implementation is reviewed independently for canonicalization, consensus safety, signer isolation, and crash consistency;
- the external witness/freshness system is separately implemented and proven before claiming protection from coordinated rollback.

Mainnet additionally requires prolonged adversarial Testnet evidence, recovery drills, independent audits, and explicit governance approval.

## 10. Non-claims and safety boundary

This document is not implementation, formal proof, external witness protection, or a claim that the current proposal path is crash-safe across restart. It does not modify consensus code, journal formats, dependencies, Genesis, Testnet/Mainnet, validator membership, keys, or economics. Do not enable a new proposal-signing mode based on this document alone.
