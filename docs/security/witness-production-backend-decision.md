# Witness production backend decision record

Date: 2026-12-12  
Status: **Proposed — operator approval and deployment facts required**  
Related: Issue #206; PR #217; `witness-operation-ledger-backend-contract.md`.

## Decision summary

Recommend PostgreSQL as the first production Witness persistence candidate, provided it is deployed as an independently administered service with synchronous durability settings appropriate to the threat model and a tested failover design.

This is a recommendation, not an approved deployment decision. No PostgreSQL dependency, schema, connection pool, migration, or runtime configuration is added by this record. Do not implement a database-specific adapter until the operator confirms the hosting and availability model.

## Why PostgreSQL is the default candidate

The Witness needs more than key/value storage. It requires atomic transactions spanning:
- a unique operation reservation and immutable request digest;
- the validator's current generation/digest and fencing epoch;
- an append-only audit sequence/record;
- the terminal operation outcome and exact receipt.

PostgreSQL provides transactions, uniqueness constraints, row-level locking, and serializable isolation primitives that can support this contract. Those features do not automatically make a deployment safe: isolation, retry rules, durability settings, replication topology, failover fencing, backups, and read routing must be explicitly configured and tested.

## Candidate comparison

| Candidate | Assessment for this protocol |
|---|---|
| PostgreSQL | Preferred initial candidate: relational constraints and transactions suit atomic operation/state/audit updates. Requires deployment and failover engineering. |
| SQLite on one host | Not recommended as the production independent Witness service for a multi-instance/failover design. Could be used only for a tightly bounded single-host prototype, never as evidence of HA durability. |
| Redis/cache | Not acceptable as the sole authority unless a separately reviewed design proves durable transactions, immutable outcomes, fencing, restore safety, and authoritative reads. |
| In-memory map | Tests only. Never production authority. |
| Flat files | Not recommended: cross-process atomicity, crash recovery, concurrent writers, and fencing become custom storage-engine responsibilities. |

## Mandatory PostgreSQL design constraints

A future adapter must prove all of the following, not merely use a transaction block:

1. **Atomic transaction:** reserve/apply/reject changes coordinate operation row, validator state, audit row, and exact receipt.
2. **Uniqueness:** database constraints enforce operation identity uniqueness and prevent two competing operations from advancing the same validator tuple.
3. **Serializable conflict handling:** serialization failures/deadlocks retry the same operation ID and digest with bounded attempts; they never create a new logical operation.
4. **Fencing:** each owner/worker epoch is checked in the same transaction as every state transition. Old workers cannot commit after ownership changes.
5. **Durability:** acknowledged commits survive the documented crash/failover model. Configuration must be explicit; asynchronous replica promotion cannot silently discard acknowledged commits.
6. **Authoritative status:** operation resolution reads the authoritative consistency domain, never a lagging replica that can report false absence.
7. **Audit integrity:** audit sequence and operation result are atomic. External log shipping may supplement but cannot replace the atomic record.
8. **Tombstones:** terminal operation IDs cannot be reused or garbage-collected while any key, journal, or restorable backup could retry them.
9. **Restore safety:** restore procedures compare monotonic recovery metadata and halt signing on rollback or uncertain recovery.
10. **Credential separation:** signer client, Witness service, migration role, backup role, and operator administration use distinct least-privilege identities.

## Deployment topologies

### Single-node development / staging
May validate schema and transaction behavior, but does not satisfy production availability or independent failover claims.

### Production with synchronous durability
Candidate topology: a primary plus a synchronously replicated standby in a separate failure domain, with a quorum/lease-based promotion mechanism that fences the former primary. The exact PostgreSQL replication mode and failover manager must be selected and tested. Never allow two writable primaries.

A standby must not be promoted if doing so can lose an acknowledged Witness commit. If safe promotion cannot be proven, Witness must remain unavailable and signing must stop.

## Required operator facts before implementation

The repository does not establish these deployment facts. The operator must decide/provide:
- where the Witness service and database will run (managed PostgreSQL, self-hosted server, or other);
- whether a second independent failure domain/standby is available;
- who administers Witness and database credentials, separately from validator signers;
- backup destination, retention, restore authority, and recovery point/objective;
- network reachability from server validators and mobile validators;
- whether mobile validators are allowed to hold signing keys locally, or only act as non-signing observers/relays;
- operational owner for certificate rotation, database upgrades, monitoring, and incident response.

## Mobile and server validator admission

The database choice does not imply that every admitted node may sign. Admission policy must distinguish:
- observer/light client;
- relay or networking participant;
- full node;
- validator with a production signing key.

Phones may be admitted as observers or relays subject to resource/rate limits. Validator signing should require a separately approved key custody and availability model. A mobile device must not bypass Witness because it is intermittently offline. All signer classes must fail closed when required Witness state is unavailable.

## Go / no-go

**Go for implementation only after** the operator confirms the deployment facts above and approves PostgreSQL (or supplies an alternative with equivalent guarantees).

**No-go for production signing** until the database adapter, HTTP operation API, signer journal guard, CLI configuration, independent service deployment, and fault-injection suite pass on the exact release commit and receive independent security review.

This document does not authorize Mainnet, Genesis, consensus, or economic changes.
