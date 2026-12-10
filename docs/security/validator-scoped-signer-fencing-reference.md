# Validator-scoped signer fencing reference model

**Scope:** isolated executable reference tests for the proposed ownership state machine.
**Status:** specification/test fixture only. This is not a production witness service or a signing fence.

## Required invariant

A validator's ownership record is keyed by the canonical pair `(chainId, validatorPublicKey)`, not by signer instance. At most one signer instance owns that validator at a time. Ownership transitions increment a monotonic epoch. Journal advances must bind the current owner, epoch, journal generation, and digest in one serialized transaction.

## Coverage

`tests/validator-scoped-signer-fencing.test.js` exercises:

- concurrent first enrollment by two different signer instances (one winner);
- exact enrollment retry without an epoch increment;
- journal advance with owner/epoch/generation/digest checks and idempotent retry;
- explicit handoff to a new owner with epoch increment;
- rejection of the previous owner after handoff;
- competing handoffs with one winner;
- fail-closed behavior when the witness backend is unavailable.

The test uses an in-memory serialized backend and a local reference state machine. Approval evidence is a test string, not a real dual-control ceremony.

## Explicit limitations

Passing these tests does not prove:

- durable or linearizable behavior across hosts, failover, partitions, or backup restore;
- independence of the witness trust domain or protection against rollback of its own storage;
- authenticated mTLS client authorization for validator-scoped operations;
- atomic integration between witness state and signer journal persistence;
- ambiguous-outcome recovery across service and signer restarts;
- that a former signer holding an exportable private key cannot sign offline;
- enforcement by HSM, PKCS#11, or another private-key custody boundary.

Production implementation remains blocked on selecting and verifying the actual backend, custody model, external approval process, API version/migration semantics, and integration environment. This reference model must never be configured or represented as production protection.

## Acceptance gate

A production implementation must retain these state-machine cases and add integration tests for paused old signers, delayed/replayed requests, network partitions, concurrent ownership changes, failover, restore/rollback, and rejection at the actual signing-key boundary. Independent security review remains required.
