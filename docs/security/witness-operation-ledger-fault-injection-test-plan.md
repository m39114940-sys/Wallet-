# Witness Operation Ledger — Fault-Injection and Acceptance Test Plan

Date: 2026-12-12  
Applies to: operation-level anti-rollback protocol described in `witness-operation-ledger-backend-contract.md`.

## Status and scope

This is a test specification only. It does not claim that the tests or operation ledger have been implemented. Every test below is a release gate for production validator signing.

## Test harness requirements

The harness must control:
- database commit acknowledgement independently from durable commit completion;
- network request delivery and response delivery independently;
- process termination at named protocol boundaries;
- concurrent requests from multiple signer and Witness instances;
- primary/replica routing, replication lag, failover and stale reads;
- wall-clock skew and lease/fencing-token changes;
- backup/restore of signer journal and Witness storage independently.

Tests must assert both returned outcomes and durable database state after reopening storage. In-memory mocks alone are insufficient for the durable-backend acceptance suite.

## A. Operation identity and idempotency

| ID | Injection / request | Required outcome |
|---|---|---|
| OP-001 | Submit a fresh operation ID and valid canonical digest | Exactly one PENDING reservation is created |
| OP-002 | Retry same ID and same digest before completion | Return the same operation record; do not create a second operation |
| OP-003 | Reuse same ID with a different digest | Permanent conflict; original record unchanged |
| OP-004 | Submit same signing tuple with two distinct IDs concurrently | At most one reservation may win; no double signature |
| OP-005 | Alter JSON key order without altering canonical semantic request | Digest remains identical under documented canonicalization |
| OP-006 | Alter chain, validator, domain separator, tuple, or message | Digest changes and prior ID reuse is rejected |
| OP-007 | Use malformed, undersized, oversized, or predictable operation IDs | Reject before reservation |

## B. Crash and ambiguous-commit boundaries

| ID | Crash point | Required outcome after restart |
|---|---|---|
| CR-001 | Before reservation transaction begins | No operation exists; signer may start a fresh attempt only after authoritative absence proof |
| CR-002 | During reservation transaction before commit | Transaction rolls back; no partial state/audit record |
| CR-003 | After reservation durable commit, before HTTP response | Status resolves to PENDING; signer does not call key until commit is authoritatively confirmed |
| CR-004 | After PENDING confirmation, before key invocation | Exact operation remains recoverable; no new operation ID |
| CR-005 | During private-key operation, before result persistence | Signer remains faulted; exact operation must be resolved; no blind re-sign |
| CR-006 | After signature result durable commit, before HTTP response | Exact retry/status returns the same committed result |
| CR-007 | After response reaches caller | Repeated exact request returns same committed result, never another signature |
| CR-008 | During terminal rejection commit | Atomic all-or-nothing transition; no partially terminal state |

## C. Network partitions and response loss

| ID | Injection | Required outcome |
|---|---|---|
| NET-001 | Drop request before it reaches Witness | No operation may be assumed accepted; authoritative status required |
| NET-002 | Witness commits PENDING but response is dropped | Signer queries exact ID; it must not use a new ID |
| NET-003 | Witness commits COMMITTED but response is dropped | Exact status query returns committed result |
| NET-004 | Delay old request until after caller timeout | Fencing prevents stale worker from committing after recovery/terminal resolution |
| NET-005 | Partition signer from Witness during signing | Signer refuses private-key use unless the required intent commit was already authoritatively confirmed |
| NET-006 | Witness unavailable during operation status lookup | Signer stays faulted; no fallback to local-only signing |
| NET-007 | Duplicate/reordered HTTP requests | Idempotent exact retries; conflicting requests rejected |
| NET-008 | HTTP response replay from a previous operation | Identity, operation ID, digest, generation, and receipt validation reject mismatch |

## D. Database consistency, concurrency and failover

| ID | Injection | Required outcome |
|---|---|---|
| DB-001 | Two Witness instances reserve the same ID concurrently | One logical operation row only |
| DB-002 | Two IDs reserve the same validator signing tuple concurrently | Unique constraint/serializable conflict prevents equivocation |
| DB-003 | Primary failover during reservation | No acknowledged commit is lost |
| DB-004 | Primary failover after commit but before response | New primary resolves exact operation consistently |
| DB-005 | Read status from lagging replica | Must not report ABSENT or an older state as authoritative |
| DB-006 | Stale worker attempts commit after fencing token changes | Commit rejected |
| DB-007 | Concurrent COMMIT and REJECT attempts | Exactly one terminal state wins; terminal record immutable |
| DB-008 | Database deadlock/serialization retry | Retry is bounded and exact; no duplicate operation |
| DB-009 | Disk full / fsync failure / storage corruption | Fail closed; never acknowledge an uncommitted state |
| DB-010 | Restore old Witness backup while signer journal remains newer | Reconciliation detects rollback and blocks signing |
| DB-011 | Restore old signer journal while Witness ledger remains newer | Witness rejects stale generation and signer remains blocked |
| DB-012 | Restore both from inconsistent points | Explicit recovery procedure; no automatic signing until consistency proven |

## E. Cryptographic and protocol binding

| ID | Injection | Required outcome |
|---|---|---|
| CRYPTO-001 | Change operation ID in a receipt | Receipt verification fails |
| CRYPTO-002 | Change request digest in a receipt | Receipt verification fails |
| CRYPTO-003 | Use another validator's receipt | Identity binding rejects it |
| CRYPTO-004 | Use another chain ID or signing domain | Domain binding rejects it |
| CRYPTO-005 | Invalid, revoked, or untrusted Witness signing key | Fail closed |
| CRYPTO-006 | Duplicate JSON keys or non-canonical payload | Reject before protocol state mutation |
| CRYPTO-007 | Expired or replayed approval token during enrollment | Reject; no silent re-enrollment |
| CRYPTO-008 | Compromise/revocation of Witness operator key | Defined rotation/revocation procedure; no silent trust downgrade |

## F. Retention, audit and operations

| ID | Injection | Required outcome |
|---|---|---|
| OPS-001 | Attempt deletion of a terminal operation tombstone | Denied by policy/constraints |
| OPS-002 | Retention cleanup runs on active PENDING operation | Operation retained |
| OPS-003 | Audit log write fails | State transition does not commit unless audit is in same atomic transaction/outbox guarantee |
| OPS-004 | Backup and restore test | Documented RPO/RTO and anti-rollback recovery proven |
| OPS-005 | Operator manually edits operation state | Tamper evidence and signer halt |
| OPS-006 | Witness service restarts during active requests | Durable state recovers; no in-memory authority |
| OPS-007 | Metrics/logs contain private key, approval secret, or sensitive payload | Test fails; secrets must not be logged |
| OPS-008 | Rate-limit exhaustion / connection flood | Bounded resources; valid status recovery remains possible |

## Mandatory assertions

Every test must prove:
1. No signature is returned before the exact operation's terminal COMMITTED record is durable and verifiable.
2. No private-key operation starts before the exact intent is durably committed and authoritatively confirmed.
3. Unknown, PENDING, stale, unavailable, or ambiguous status always blocks signing.
4. A terminal operation never changes state or digest.
5. No stale replica, old worker, backup restore, or delayed request can move the signer backwards or authorize a conflicting signature.
6. The same operation ID and digest always resolve to one immutable result.
7. No test depends solely on an in-memory fake to claim production durability.

## Exit criteria

- All OP, CR, NET, DB, CRYPTO, and OPS tests pass against the selected production database engine.
- Crash/recovery suite is repeated across at least two independent Witness service instances.
- A reviewer independent of the implementation verifies the database constraints, transaction boundaries, fencing semantics, and failure tests.
- CI evidence is tied to the exact reviewed commit.
- Security owner explicitly approves enabling the production signing path.

Until then, the signer must remain unavailable for production validator signing.
