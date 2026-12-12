# Managed PostgreSQL deployment contract for Witness

Date: 2026-12-12  
Decision: **Managed PostgreSQL preferred; provider not yet selected**  
Related: PR #218; Issue #206.

## Decision

The project owner selected a managed PostgreSQL service rather than operating the database on a self-managed VPS.

This selects the operating model, not a vendor, region, service tier, or production topology. No provider account, database, credentials, endpoint, or cloud resource has been created by this repository change.

## Non-negotiable security requirements

A candidate managed service is acceptable only if its documented product tier and actual configuration can satisfy all of the following:

1. PostgreSQL 15 or later with supported transactions, constraints, row locks, and required trigger behavior.
2. Durable acknowledged commits. The provider must document what an acknowledged commit means under host, storage, and availability-zone failure.
3. High availability with a promotion model that does not silently discard acknowledged Witness commits. If the provider cannot prove this, the Witness service must stop signing-related operations during uncertain failover.
4. Authoritative status reads. The adapter must route operation resolution to the primary or a provider-guaranteed linearizable/read-after-write endpoint; asynchronous read replicas cannot answer authoritative ABSENT.
5. Point-in-time recovery and backups, with documented retention and a tested restore procedure.
6. TLS for all database connections, certificate validation, and private networking or tightly restricted network policy.
7. Separate least-privilege identities for the Witness runtime, schema migration, backup/restore, and human administration.
8. Auditability for privileged database operations, credential rotation, access revocation, and security events.
9. Connection limits, resource quotas, maintenance windows, upgrade policy, and availability commitments suitable for a security-critical service.
10. Export/restore portability so the project is not locked into an untestable recovery path.

Marketing labels such as “managed”, “high availability”, or “multi-zone” are not sufficient evidence. Obtain product-tier documentation and test the selected configuration.

## Required deployment topology

Preferred initial production candidate:
- Witness HTTPS service deployed independently from validator signer processes.
- Managed PostgreSQL primary with provider-supported synchronous HA/failover semantics.
- Private network path from Witness service to database.
- No direct database access from mobile validators or public clients.
- Database credentials available only to the Witness service and controlled operations roles.
- Independent encrypted backups and a rehearsed restore process.

Do not assume cross-region replication is synchronous. A geographically distant asynchronous replica may be useful for disaster recovery but must never be promoted if doing so can lose an acknowledged operation. During uncertain recovery, fail closed.

## Provider selection checklist

Before selecting a vendor/tier, record:
- exact PostgreSQL major version and managed service tier;
- primary/standby topology and synchronous replication guarantees;
- behavior during automatic failover and network partitions;
- whether acknowledged transactions can be lost during promotion;
- primary endpoint and read-after-write guarantees;
- private networking, TLS and certificate rotation support;
- backup retention, PITR window, export format, and restore test procedure;
- region and availability-zone choices;
- connection/resource limits and maintenance policy;
- audit logs, admin MFA, role separation, and secret management;
- monthly cost, data egress, and ability to migrate away.

If any critical durability or failover claim is ambiguous, treat it as unsupported until the provider confirms it in writing and the behavior is tested.

## Mobile and server participants

Mobile validators and server validators must not connect directly to PostgreSQL. They communicate with the Witness HTTPS API. The Witness service alone owns database credentials.

Admission to the network is separate from authority to sign:
- phones may join as observers or relays subject to resource and abuse controls;
- full-node status requires independent validation and resource policies;
- validator signing requires separately approved key custody, availability, and Witness enforcement;
- intermittent connectivity never permits a signer to bypass Witness or fall back to local-only authorization.

## Secrets and access lifecycle

- Store database credentials in the hosting platform's secret manager, not source code, mobile apps, environment examples, or logs.
- Rotate credentials with overlapping controlled deployment and revoke old credentials after verification.
- Use separate credentials for runtime and migrations.
- Require MFA and audited break-glass access for human administrators.
- Never expose a database URL or credential in CI logs, issue comments, test fixtures, or client configuration.

## Rollout gates

1. Select provider, region, tier, and topology using the checklist above.
2. Obtain written durability/failover semantics for acknowledged commits.
3. Provision a non-production instance with private networking and TLS.
4. Apply the reviewed schema through a migration-only identity.
5. Implement and test the adapter against that exact managed PostgreSQL tier.
6. Inject connection loss, primary failover, stale reads, restore, and ambiguous commit outcomes.
7. Verify signer fail-closed behavior during every uncertain state.
8. Complete independent security review and approve production enablement separately.

## Current status

The managed-service operating model is approved by the project owner. The provider, service tier, region, topology, credentials, and infrastructure remain unselected/unprovisioned. This document does not authorize production signing and does not claim the DDL is deployable without migration tests.
