# Signer journal / external Witness write-path gap

Status: release-blocking security design finding (2026-12-12)

## Verified implementation facts

The current signer CLI performs a one-time startup reconciliation. The provider must expose `readSignerAntiRollbackWitness`, and the startup gate compares the external generation and journal digest with the local journal before authorizing startup.

After that gate, `signer-cli.js` constructs `RemoteValidatorSignerService` with the local `ValidatorSignerJournal`. The journal's `signOne()` path performs local durable writes:
1. persist an intent record;
2. invoke the private-key provider;
3. verify the returned signature;
4. persist the signed record.

The journal exposes no external Witness transition callback. The CLI/provider contract has no `advanceSignerAntiRollbackWitness`, `beforeSignerJournalWrite`, or equivalent method. Repository-wide code search returned no implementation of those names. The Witness service's `advance` operation exists, but is not wired into the journal signing path.

Therefore the current implementation can pass its startup freshness check and subsequently make local journal progress without advancing the independent anti-rollback witness. A restored older local journal can potentially be presented on a later restart if the external anchor still matches that old state. Startup checks alone do not close this write-path gap.

## Why a naive callback is unsafe

Simply calling remote `advance` before or after `persist()` is not a correct fix:
- Remote-first then local-write failure leaves the external generation ahead of local durable state.
- Local-first then remote failure leaves local state ahead of the external anchor.
- A crash or lost response between either pair of operations creates an ambiguous outcome.
- The current witness record stores a generation and digest, but no durable pending-operation state sufficient to reconstruct a missing local intent after a crash.
- The current startup gate requires an exact digest match, so it cannot safely recover either ambiguous state by guessing.

A naive hook could permanently brick a signer or, worse, accidentally authorize a state transition whose durability was not established.

## Required protocol before implementation

Implement a versioned, crash-recoverable journal/Witness transaction protocol. At minimum:

1. Define a canonical operation ID and canonical prepared-intent bytes; bind chain ID, validator key, signer-instance/fencing epoch, journal generation, prior digest, next digest, and exact signing preimage.
2. Add explicit Witness states for prepared, committed, and aborted transitions, with linearizable CAS and idempotent exact retries. A read-only receipt must be cryptographically authenticated and bound to the operation ID.
3. Persist a local prepare record and fsync it before contacting Witness. Do not call the private-key provider until the Witness confirms the exact prepared transition and the local process verifies the returned receipt.
4. Define deterministic recovery for every crash boundary: before local prepare, after local prepare, after remote prepare, after remote commit, after signing, and after local signature persistence. Ambiguous responses must be resolved by reading the exact operation state; never create a new generation blindly.
5. Bind every transition to a monotonic signer fencing epoch enforced by the key-holding signer/HSM, not merely by a local lock or a revocable network lease. An old host must be unable to sign after ownership transfer.
6. Make startup reconciliation understand and verify pending transitions and signed completion records, without weakening exact chain, journal, proof, or anti-rollback checks.
7. Add fault-injection tests for each crash point, response loss, concurrent writers, stale host, restored backup, backend rollback, and independent-host contention against a real durable linearizable backend.

## Release gate

Until this protocol is implemented and verified:
- keep production signing disabled;
- do not treat the current in-memory backend or local journal lock as independent anti-rollback protection;
- do not merge PR #185 as production-ready;
- do not activate Mainnet or real funds.

This document records a verified gap and a safe implementation contract. It does not claim the protocol is implemented.
