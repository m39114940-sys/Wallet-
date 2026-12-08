# Durable file witness prototype: concurrency and deployment boundary review

**Reviewed baseline:** PR #162 head `8f3e3a29247efc17d2d0b1a3f15c00fe9b9b11a3`.

**Status:** source-level review only. This document is not a concurrency fix or production approval.

## Decision

**NO-GO for concurrent instances, multi-process use, multi-host witness coordination, signer gating, or deployment.** The bounded-read change in PR #162 improves input-size handling during initialization. It does not change the single-process consistency model of the file-backed witness prototype.

## Evidence and failure mode

The adapter restores the complete JSON snapshot into a process-local in-memory reference model during `initialize()`. A reservation mutates that local model and replaces the complete file using a temporary file and atomic rename. There is no lock, transaction generation compare-and-swap, append-only journal, or cross-process serialization around the read-modify-write sequence.

Two independent instances can therefore:

1. Initialize from the same snapshot and both observe an empty reservation slot.
2. Reserve different payloads for the same chain, validator, key epoch, height, round, and operation.
3. Persist their own snapshots independently using atomic rename.
4. Both return a successful reservation even though the final file contains only the last replacement.

The first successful reservation can be erased from the surviving file while its caller has already received success. Atomic rename prevents readers from observing a partially written replacement; it does **not** serialize the full transaction or prevent lost updates.

A similar lost-update race can erase otherwise unrelated reservations when both instances start from the same older snapshot.

## Separate-device limitation

A local journal on validator A's device cannot coordinate with an independent local journal on validator B's device. A file lock on A's disk would not serialize B's disk. A shared network filesystem would introduce a separate filesystem/locking trust and failure model and is not an approved substitute for a distributed witness protocol.

The validator's private signing key must remain on its own device. Distributed coordination should exchange authenticated protocol messages and evidence, not private keys or shared signer state.

## Required design boundaries

- Treat each validator's local durable journal as local crash-recovery state, not as a network-wide anti-double-sign or anti-rollback authority.
- Reject concurrent processes targeting one journal until a separately reviewed local serialization mechanism is implemented and tested.
- Do not automatically break stale locks based only on PID, hostname, or wall-clock lease expiry; PID reuse, clock rollback, host reboot, and partitions can make ownership ambiguous. Recovery must fail closed until an explicit, auditable recovery procedure is designed.
- Do not claim multi-host safety from local atomic rename, fsync, checksums, local sequence numbers, or a shared directory.
- Any distributed witness design needs independently authenticated identities, freshness and membership lifecycle, replay/equivocation handling, partition behavior, and a separately approved quorum/fault model. This review deliberately selects none of those parameters.
- The protocol must not authorize a signature when witness freshness or durable reservation status is unavailable or ambiguous.

## Acceptance criteria before changing the NO-GO decision

1. A deterministic same-host test launches two independent processes against one journal and proves that two conflicting reservations cannot both be acknowledged.
2. A concurrent distinct-slot test proves that neither committed reservation can be lost.
3. Process termination is injected before and after each durable commit boundary; recovery must never lose an acknowledged reservation.
4. Lock ownership, process death, stale state, reboot, filesystem behavior, and supported operating systems are explicitly tested.
5. A separate multi-host simulation models independent validator devices, message delay/loss, partition, Byzantine witness behavior, stale responses, replay, and conflicting reservations.
6. A separately approved witness identity, membership, quorum, fault-bound, recovery, and cryptographic-message contract exists before any production integration.
7. Source review proves the signer cannot run before local durable intent and required distributed freshness checks succeed.

## Scope and safety

This review changes documentation only. It does not add locks, distributed serialization, quorum logic, cryptographic verification, signer integration, or runtime gates. No consensus rules, validator registry, keys, ledger, Genesis, Testnet/Mainnet settings, or economic parameters are changed.

PR #162 remains a draft prototype and must not be merged or deployed as a production anti-rollback or signing control. Its prerequisite stack remains unmerged.
