# Proposal-intent journal concurrency design

## Status

**Design review only — no concurrency mechanism selected or implemented.**

This document follows the bounded-read hardening in PR #154 and the lost-update analysis in PR #153. It is not approval for validator signing, production use, or deployment.

## Audience and decision

For SmartNode maintainers deciding how proposal-intent state can be updated safely when more than one process may access a validator's journal.

The decision required before implementation is: **what is the supported ownership and concurrency model for a journal?**

## Evidence and current boundary

The current `DurableFileProposalIntentPrototype` is a local file-backed adapter around an in-memory reference model. It writes a complete snapshot through a temporary file, fsyncs that file, renames it over the canonical path, and attempts to fsync the containing directory on non-Windows platforms.

Atomic rename prevents readers from observing a partially written replacement in the usual local-filesystem model. It does not make the preceding read-modify-write sequence atomic across processes.

PR #153 documents a concrete lost-update interleaving: two instances load the same state, reserve different requests for the same signing slot, and each persists its own snapshot. The later replacement can erase the earlier reservation.

PR #154 bounds journal reads to 1 MiB and checks the opened descriptor. That hardening does not add inter-process serialization, compare-and-swap, or external anti-rollback protection.

## Goals

- Prevent two independent writers from successfully claiming conflicting signing intents for the same validator/height/round/operation slot.
- Preserve fail-closed behavior after uncertain persistence outcomes.
- Define crash recovery and stale-owner handling before code is written.
- Keep the journal's durability guarantees separate from external anti-rollback guarantees.

## Non-goals

- Selecting witness quorum size, witness identities, trust model, or network protocol.
- Enabling hybrid signatures or changing consensus, signer, validator registry, keys, Genesis, Testnet/Mainnet, or economics.
- Claiming protection against coordinated rollback of the host, disk, and backups.
- Treating a local file lock as a trusted external freshness anchor.

## Candidate approaches

### A. Single-writer process ownership

One designated process owns the journal and serializes all mutations. Other processes submit requests over a narrowly defined local IPC boundary; they never open the journal for mutation.

**Advantages:** smallest conceptual concurrency surface; avoids multiple independent snapshot writers.

**Risks / questions:** the IPC authentication boundary, process supervision, owner crash/restart, stale socket cleanup, and whether all signer paths can be forced through the owner must be specified. A second process must not silently fall back to direct file access.

### B. OS-level exclusive lock around the full transaction

Acquire an exclusive lock before reading the latest snapshot; hold it through validation, state transition, durable replacement, and release. The lock must cover the entire read-modify-write transaction, not only the final rename.

**Advantages:** can preserve the current file format and transaction shape on supported local filesystems.

**Risks / questions:** lock behavior differs by OS and filesystem; advisory locks require every writer to cooperate; stale lock recovery and process death semantics must be tested; network filesystems and container/volume mounts may not provide the assumed semantics. Lock acquisition failure or uncertain ownership must fail closed.

### C. Transactional embedded database

Use a database with documented transaction and durability semantics, and enforce a unique key for the signing slot inside a transaction.

**Advantages:** transactional serialization and uniqueness constraints are a natural fit for conflicting slot claims; avoids hand-rolling snapshot compare-and-swap.

**Risks / questions:** journal mode, synchronous durability settings, filesystem assumptions, backup/restore, schema migration, corruption recovery, multi-process behavior, and platform support require explicit validation. A database transaction still does not provide an external monotonic freshness anchor.

### D. Append-only journal with generation/CAS

Persist state transitions as append-only records with a monotonically increasing generation and reject stale writers through an atomic compare-and-swap primitive.

**Advantages:** explicit transition history and easier forensic reconstruction than replacing a full snapshot each time.

**Risks / questions:** a file alone does not automatically provide atomic CAS; record framing, torn-tail recovery, compaction, concurrent append coordination, and authenticated integrity need a separate design. A local generation counter can itself be rolled back with the storage.

## Required invariants for any selected approach

1. At most one accepted intent exists for a given validator, key epoch, height, round, and operation slot, unless the protocol explicitly defines a safe alternative.
2. A writer validates against the latest committed state while holding the serialization primitive.
3. A successful API acknowledgement occurs only after the transition reaches the documented durable commit point.
4. A crash or ambiguous write outcome cannot cause the process to continue signing from an unverified in-memory state.
5. Lock loss, stale generation, storage error, unsupported filesystem behavior, or uncertain recovery causes fail-closed behavior.
6. Recovery must not silently initialize an absent journal or discard conflict evidence.
7. Concurrency control and anti-rollback freshness are separate controls; satisfying one must not be represented as satisfying the other.

## Required adversarial verification

Before any implementation is considered:

- Two independent processes attempt different reservations for the same slot at the same time; exactly one may commit.
- Two processes reserve distinct slots concurrently; neither update may be lost.
- Process termination is injected before commit, during persistence, after durable commit, and before acknowledgement.
- A process pauses while holding ownership; a second process must not steal ownership based only on an unsafe timeout.
- Lock acquisition, lock release, database busy/locked, stale generation, and I/O errors are injected.
- Restart/recovery is repeated after each crash point.
- The tests run on every supported OS and on the actual intended storage/filesystem class; unsupported combinations are rejected rather than assumed safe.
- Backup restore and old-snapshot replay are tested separately from concurrency tests.

## Decision still required

The repository evidence does not establish whether SmartNode intends one signer-owning process per validator, multiple local validator processes sharing storage, or multiple hosts sharing a journal. Those deployment facts determine whether A, B, C, or a different architecture is appropriate.

**Do not implement a lock or database choice until the supported deployment topology and platform/filesystem contract are approved.** A local lock is not a substitute for a witness quorum or external anti-rollback anchor.

## Acceptance gate

A future implementation PR must include:

- the approved ownership/deployment model;
- a documented transaction/lock boundary and crash-recovery contract;
- explicit OS and filesystem support matrix;
- adversarial multi-process tests proving no lost update and no duplicate slot claim;
- evidence that all signer entry points use the same serialization boundary;
- a separate statement of what anti-rollback threats remain;
- CI results on the exact proposed head.

Until those conditions are met, this prototype remains unsuitable for validator signing or production deployment.


## Deployment assumption supplied by project owner

Treat the supported deployment target as **multiple validators on separate machines**, potentially across independent networks or regions. Also assume that multiple processes may accidentally or intentionally access one machine's local journal unless the implementation prevents this.

This is a conservative design target, not a claim that the current repository already supports distributed validators safely.

Consequences:
- A host-local file lock can only serialize cooperating processes on that host and supported filesystem; it cannot coordinate validators on different machines.
- A shared network filesystem must not be assumed safe for consensus-critical state without explicit locking, durability, partition, and failure-semantics evidence.
- Each validator must retain exclusive control of its own private signing keys. Distributed coordination must exchange authenticated protocol evidence, never private key material.
- A validator must not treat another validator's local journal as authoritative proof of its own signing history.
- Network partitions must not create a path to bypass the consensus safety rules. Loss of required evidence means stop signing or follow an already-approved safe consensus rule, not invent a local override.

## Economic preservation invariants

Any concurrency, witness, or anti-rollback work must be economically non-invasive:

1. No change to token supply, issuance schedule, validator rewards, fee rates, fee split, treasury rules, burn rules, staking weights, slashing rules, or validator eligibility.
2. No new fee, bond, deposit, reward, or penalty is introduced by the protection mechanism.
3. No economic state transition is accepted merely because a local journal or witness service is unavailable.
4. Protection metadata and witness messages are not ledger transfers and must not mint, burn, lock, or redirect SNN.
5. Any future proposal that could affect liveness, validator participation costs, reward timing, or transaction throughput must be separately measured and approved before implementation.
6. The existing economic configuration is treated as immutable during this security work; if a code path appears to require an economic change, stop and raise a separate decision.

## Distributed protection boundary (design requirement, not selected protocol)

The eventual design must distinguish three separate layers:

- **Local signer safety:** per-validator durable intent state and a single serialization boundary for all local signing entry points.
- **Consensus/network safety:** validators exchange protocol messages and certificates under the existing consensus rules. No validator may gain authority merely by being reachable or by claiming a newer local height.
- **Independent freshness / anti-rollback:** a separately governed mechanism may be needed to detect restoration of an old validator state or coordinated rollback. Its identities, quorum threshold, fault assumptions, authentication, availability, and recovery procedure remain undecided.

A quorum must not be selected by guesswork. Its size and fault tolerance depend on the threat model, number and independence of witness operators, network assumptions, and the exact safety property being proved. The design must explicitly state whether witnesses can be Byzantine, colluding, offline, or rolled back together.

## Additional distributed adversarial acceptance tests

- Two validators on separate hosts attempt conflicting proposals for the same consensus slot; the existing consensus safety rules must prevent conflicting finalization.
- A host is restored from an old disk image while peers retain newer finalized state; the restored host must not sign until its freshness is re-established under the approved protocol.
- Network partition separates validators and any proposed witness service; no partition may cause unsafe signing or duplicate finalization.
- A malicious or stale peer supplies an old but correctly authenticated checkpoint; freshness validation must reject it when the approved protocol says it is stale.
- A witness quorum becomes unavailable; verify the explicit liveness-versus-safety behavior without changing token balances or reward accounting.
- Run the same adversarial cases with multiple local processes on one host and multiple hosts on separate networks.

## Economic and security release gate

Before any implementation is eligible for Testnet consideration, reviewers must verify both:
- the distributed signing/freshness safety properties above; and
- a byte-for-byte or otherwise rigorous comparison showing no unintended changes to economic parameters and state-transition rules.

Passing security tests alone does not authorize a Testnet/Mainnet rollout. Any rollout requires a separate explicit approval and migration/rollback plan.
