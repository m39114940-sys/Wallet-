# Managed PostgreSQL deployment contract for Witness

Date: 2026-12-12  
Decision: **Amazon RDS for PostgreSQL, Multi-AZ DB instance deployment, Europe (Paris) eu-west-3 — selected as the preferred target, not provisioned**  
Related: PR #218; Issue #206.

## Decision

The project owner selected a managed PostgreSQL service rather than operating the database on a self-managed VPS. The preferred provider is **Amazon Web Services (AWS), using Amazon RDS for PostgreSQL**.

Preferred initial target:
- Region: Europe (Paris), `eu-west-3`.
- Deployment: **Multi-AZ DB instance deployment with one synchronous standby**, not a single-AZ instance.
- Engine: a currently supported PostgreSQL major version compatible with the tested adapter and schema (initial candidate PostgreSQL 17; pin the exact minor release at provisioning).
- Network: private subnets in a VPC; public accessibility disabled.
- Storage encryption at rest and TLS with certificate verification in transit.
- Automated backups and point-in-time recovery (PITR), with independent encrypted backup/export and rehearsed restore.
- Runtime and migration identities separated; MFA and audited break-glass administration.

Why this choice:
- AWS documents RDS PostgreSQL support for VPC deployment, SSL/TLS, snapshots, point-in-time restore, and Multi-AZ.
- The RDS Multi-AZ DB instance deployment maintains a synchronous standby in a different Availability Zone.
- Paris is an AWS RDS region and supports PostgreSQL Multi-AZ DB cluster/instance features.
- RDS pricing is usage-based and varies by region, instance class, storage, backup, and data transfer. Obtain an estimate before provisioning; do not assume this is the cheapest option.

This is an architectural target only. No AWS account, database, credentials, endpoint, or cloud resource has been created by this repository change. The selected configuration must still be validated against the exact AWS documentation and behavior at provisioning time.

## Why Multi-AZ DB instance rather than Multi-AZ DB cluster

Use the Multi-AZ DB instance deployment with a synchronous standby for the first Witness adapter target. AWS documents PITR for RDS DB instances; AWS documents limitations for Multi-AZ DB clusters, including that PITR is not supported for deleted clusters and cross-Region automated backups are unsupported. Re-evaluate the cluster option only if its recovery and operational trade-offs are explicitly tested and documented.

## Threat model: database or Witness-host compromise

**A managed database is not a security boundary against an attacker who obtains privileged database credentials or compromises the cloud account.** Encryption at rest and private networking reduce exposure but do not stop an authorized malicious administrator or compromised runtime from issuing valid SQL writes.

Potential effects:
- database-only read compromise: disclosure of validator identifiers, operation metadata, digests, and receipts; private keys must never be stored there;
- database write/admin compromise: tampering with Witness state, operation outcomes, audit rows, or fencing metadata; possible rollback or false status answers;
- Witness application-host compromise: abuse of its database credentials and API authority; possible unauthorized operation submissions;
- cloud-account/control-plane compromise: potential control over database, backups, network policy, secrets, and service deployment.

Required containment:
1. The database stores Witness coordination state only. It never stores validator private signing keys, seed phrases, or wallet secrets.
2. Validator signing keys remain outside the database and outside the general-purpose Witness host; use separately controlled signer/key custody (HSM or equivalent protected signing boundary) before any production signing.
3. A database response alone must not be treated as proof that an operation is safe to sign. Signed, validator-bound receipts and monotonic/fencing checks must be verified by the signer.
4. Keep a durable local signer journal and enforce anti-rollback locally as an additional independent control. A database restore or rollback must not reset the signer's monotonic safety state.
5. For production, require independent Witness attestations across separate security domains (separate credentials/accounts and preferably separate providers/operators) before authorizing a validator signature. Define the quorum and fail-closed behavior in the protocol before production; one compromised database must not be able to fabricate a quorum.
6. Export critical operation receipts/audit checkpoints to separately administered immutable or append-only storage. Database triggers are defense-in-depth, not protection against a database superuser.
7. Use separate cloud accounts/projects for production and recovery where feasible; restrict IAM by role, require MFA, short-lived credentials, and alert on privileged changes, snapshot access, security-group changes, secret reads, and backup deletion.
8. If database integrity, failover history, witness quorum, signer journal, or receipt verification is uncertain, stop signing-related operations. Do not accept stale replica reads or treat an ambiguous `NOT_FOUND` as proof that an operation never existed.
9. A database or Witness outage may reduce validator availability. It must not cause fallback to local-only signing or a relaxation of consensus validation.
10. Restore into an isolated environment first; reconcile operation IDs, generations, fencing epochs, signed receipts, and independent checkpoints before returning the Witness service to signing authorization.

This architecture can contain a single database compromise, but it cannot honestly promise zero network impact if the Witness service, signer boundary, cloud account, and independent witnesses are all compromised or if the consensus implementation itself has a flaw.

## Non-negotiable service requirements

The selected AWS account, region, and exact RDS configuration are acceptable only if all of the following are demonstrated:

1. PostgreSQL 15 or later with tested transactions, constraints, row locks, and trigger behavior.
2. Documented durability semantics for acknowledged commits and synchronous standby behavior.
3. Failover behavior that does not silently discard acknowledged Witness commits. If this cannot be demonstrated, stop signing-related operations during uncertain failover.
4. Authoritative operation-status reads from the primary; asynchronous read replicas must never answer authoritative ABSENT.
5. Automated backups, PITR, retention policy, and a tested restore procedure.
6. TLS with certificate validation and private networking; database public access disabled.
7. Separate least-privilege identities for Witness runtime, schema migration, backup/restore, and human administration.
8. CloudTrail/RDS/audit visibility for privileged database and control-plane actions, plus alerting and credential rotation.
9. Resource limits, maintenance windows, patch policy, and service availability commitments suitable for a security-critical service.
10. Export/restore portability and an independently tested recovery path.

Marketing labels such as “managed”, “high availability”, or “multi-zone” are not sufficient evidence. Test the exact configuration.

## Required deployment topology

- Witness HTTPS service deployed independently from validator signer processes.
- RDS PostgreSQL private in a VPC, with public access disabled.
- Witness service is the only application component with runtime database credentials.
- No direct database access from mobile validators, server validators, or public clients.
- Independent encrypted backups and a rehearsed restore process.
- Independent Witness attestations and external immutable checkpoints are required before production signing.

Do not assume cross-region replication is synchronous. A geographically distant asynchronous replica may be useful for disaster recovery but must never be promoted if doing so can lose an acknowledged operation. During uncertain recovery, fail closed.

## Mobile and server participants

Mobile validators and server validators must not connect directly to PostgreSQL. They communicate with the Witness HTTPS API. The Witness service alone owns database credentials.

Admission to the network is separate from authority to sign:
- phones may join as observers or relays subject to resource and abuse controls;
- full-node status requires independent validation and resource policies;
- validator signing requires separately approved key custody, availability, and Witness enforcement;
- intermittent connectivity never permits a signer to bypass Witness or fall back to local-only authorization.

## Secrets and access lifecycle

- Store database credentials in AWS Secrets Manager or an equivalent secret manager, not source code, mobile apps, environment examples, or logs.
- Rotate credentials with overlapping controlled deployment and revoke old credentials after verification.
- Use separate credentials for runtime and migrations.
- Require MFA and audited break-glass access for human administrators.
- Never expose a database URL or credential in CI logs, issue comments, test fixtures, or client configuration.

## Rollout gates

1. Confirm the selected AWS region, engine version, instance class, Multi-AZ configuration, backup retention, and cost estimate.
2. Obtain and review the exact durability/failover semantics for acknowledged commits.
3. Provision a non-production RDS instance with private networking and TLS.
4. Apply the reviewed schema through a migration-only identity.
5. Implement and test the adapter against that exact managed PostgreSQL tier.
6. Inject connection loss, primary failover, stale reads, restore, malicious row mutation, privileged role compromise, and ambiguous commit outcomes.
7. Verify signer fail-closed behavior during every uncertain state.
8. Design and test independent Witness quorum, signer-side receipt verification, and immutable checkpoint recovery.
9. Complete independent security review and approve production enablement separately.

## Migration correction and verification boundary

A source review found malformed single-dollar delimiters in two PL/pgSQL function bodies. They were corrected to PostgreSQL `$` dollar-quoted bodies, and `tests/witness-postgresql-schema.test.js` now guards the five function delimiters and required schema elements. This is a static source-level regression test only. It does **not** parse or execute SQL, validate trigger semantics, or prove PostgreSQL 15+ compatibility. A real PostgreSQL migration/rollback test remains mandatory before deployment.

## Current status

The managed-service operating model and preferred AWS RDS target have been selected. The AWS account, exact tier, database, credentials, endpoint, and infrastructure remain unprovisioned. The threat model and containment requirements are design requirements, not implemented protections yet. This document does not authorize production signing and does not claim the DDL or adapter is production-ready.
