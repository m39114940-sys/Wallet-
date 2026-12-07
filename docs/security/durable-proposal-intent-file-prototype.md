# Durable proposal-intent file prototype

**Status:** isolated experimental adapter for the in-memory reference model. Not a production journal or signer control.

## What it exercises

- Persists the reference model's versioned snapshot using a unique temporary file.
- Writes all bytes, fsyncs the temporary file, atomically renames it, and fsyncs the parent directory on non-Windows platforms.
- Restores through the reference model's strict snapshot validator.
- Persists a conflicting-slot transition and its evidence before returning the conflict.
- Persists each lifecycle transition before acknowledging it to the caller.
- Poisons the in-memory instance after an ambiguous persistence failure; restart and reconciliation are required.
- Rejects missing files unless creation is explicitly requested, corrupt snapshots, wrong policy generations, and symlink paths.

## High-value tests

The focused tests cover restart recovery of an unresolved signer outcome, conflict evidence durability, signature lifecycle persistence, missing/corrupt-file handling, generation mismatch, symlink rejection, and a failed write that poisons the instance.

## Explicit limitations

- The adapter wraps `InMemoryProposalIntentModel` and its test-only `restoreForTest` API. It is not integrated into `Consensus.propose()`, `ConsensusSafetyStore`, or any production signer.
- The reference model stores digests and lifecycle metadata, not the complete canonical proposal bytes, block bytes, polka certificate, or signature. It therefore cannot reconstruct or independently verify a real proposal after restart.
- No inter-process lock or multi-host serialization is implemented.
- No external monotonic freshness anchor, authenticated witness, quorum, or coordinated-rollback resistance exists.
- File and directory durability vary by operating system, filesystem, storage controller, and power-loss behavior. Windows directory fsync is not performed here.
- Parent directory creation/ownership policy and deployment hardening are intentionally outside this prototype.

## Safety boundary

Do not use this adapter to authorize signing, gossip, validator operation, or Testnet/Mainnet deployment. It is a bounded persistence experiment to expose lifecycle and crash-boundary issues before any runtime design is considered. Production implementation requires a separately approved canonical byte format, immutable proposal payload storage, signer idempotency contract, concurrency control, external freshness policy, migration plan, independent review, and crash/recovery testing on supported deployment filesystems.

No production runtime, consensus, signer, keys, registry, Genesis, Testnet/Mainnet, or economic parameters are changed.
