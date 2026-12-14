# Community Authority Standby Succession — Reference v1

**Status:** deterministic reference model and tests only. Not consensus-integrated and not an authority-election or signature-authorization implementation.

## Purpose

The community Witness seat must not become permanently unusable when its active representative loses access, while also preventing the three fixed authorities from bypassing the community role during an operation.

The election therefore produces a primary and a deterministic ordered standby list from one frozen candidate snapshot and one finalized randomness transcript. This reference model covers only the first standby. It never selects a replacement based on a live score, local timeout, API response, or operator declaration.

## Safety invariants

1. The active authority set is frozen for every operation from INTENT through RESULT.
2. A standby cannot replace the primary during an in-flight operation.
3. An operation already started under authority-set version N must finish or be safely abandoned under version N; it cannot be completed by version N+1.
4. A timeout alone is not proof of failure and never authorizes succession.
5. The standby must have been elected in advance for the active authority's epoch.
6. The standby must prove possession of its authority key and a successful durable-state recovery exercise.
7. The transition must be finalized and activate only at the next epoch boundary.
8. The old authority becomes read-only for historical audit after the new set activates.
9. If any gate is missing, the active set remains unchanged and protected signing remains fail-closed.
10. No quorum downgrade or silent substitution is permitted.

## Reference transition

Inputs bind:
- active authority ID, active epoch, and current authority-set version;
- standby authority ID, election epoch, ordered rank, key-possession result, and recovery result;
- target epoch, finalized failure reason/evidence, finalized transition certificate, and next authority-set version;
- current operation state and the authority-set version to which it belongs.

The reference helper returns one of four outcomes:

| Outcome | Meaning |
|---|---|
| `ACTIVE_UNCHANGED` | No finalized failure transition is being requested. |
| `SUCCESSION_BLOCKED_IN_FLIGHT` | At least one operation is unresolved; all such operations remain bound to the old authority set. |
| `SUCCESSION_PENDING` | One or more epoch, evidence, certificate, rank, key, or recovery gates are missing. |
| `SUCCESSION_ACTIVATED` | Every modeled gate is present; the standby becomes active in the next authority-set version and the old authority is read-only. |

The first standby is not silently skipped. If it is disqualified or cannot prove readiness, a separately finalized succession/election result must establish the next candidate. This helper does not invent that result.

## Failure classes

The model recognizes finalized reasons: unavailability, key compromise, voluntary exit, and permanent failure. A local timeout or missing network packet is not itself a finalized failure reason. Production consensus must define the evidence required for each class and distinguish network partition from attributable refusal.

## What this model does not prove

The helper accepts boolean fields that represent already-verified evidence. It does not authenticate those booleans, verify signatures, prove operator independence, or verify that the transition certificate is included in finalized consensus state. Those checks must be performed by the consensus state machine against pinned keys, epoch snapshots, and policy versions.

It also does not implement:
- P2P election gossip or candidate discovery;
- randomness generation or beacon verification;
- standby ranking or appeals;
- operation-specific Witness v2 signer integration;
- external rollback-resistant storage;
- a production authority-set migration.

## Required production gates

Before activation:
- bind the election transcript and standby order to the finalized candidate snapshot and randomness beacon;
- verify the failure evidence and transition certificate cryptographically and through consensus state;
- ensure the operation journal proves that zero operations remain unresolved under the old set;
- verify standby key possession and independent durable recovery;
- atomically commit the new authority-set version and activation epoch;
- test partitions, old backups, delayed messages, conflicting transition certificates, primary/standby collusion, and key compromise;
- prove every honest node reconstructs the same transition from finalized history.

**Release gate:** keep this helper reference-only until the full P2P election, authenticated evidence, finalized transition, and Witness v2 signer path are independently reviewed.
