# Remote signer and witness readiness audit — 2026-12-11

**Status:** engineering audit and integration gate; not a production approval.
**Baseline:** `main` at `f109f038446c23d1dd847f69efe24579f70a7025`.
**Candidate work:** `work/reconcile-pqc-remote-signer-2026-12-10`, compared with `main` as 366 commits ahead and 0 behind at audit time.
**Scope:** source and design evidence for remote validator signing, local anti-equivocation journal, remote witness, durable witness storage, and experimental CometBFT/ABCI work.
**Explicit exclusions:** no Mainnet activation, no Testnet migration, no Genesis/economics/validator-set change, no real-funds operation, and no merge authorization.

## Executive decision

The candidate branch contains a substantial remote-signer and witness prototype, including a local signer journal, HTTPS/mTLS adapters, a witness service, a local append-only WAL prototype, a light-client proof component, and extensive tests. This is meaningful engineering progress, but it is **not a production-safe distributed anti-rollback system**.

The most important verified gap is in the startup path: the 2026-12-10 audit states that the signer CLI creates the local journal and service and then opens its listener without first requiring a fresh witness quorum result and reconciliation of the chain tip, node safety journal, signer history, and witness generation. The witness service also has no proven multi-host linearizable backend or quorum certificate in the inspected prototype. A local SHA-256 receipt identifier is not a signature or quorum proof.

**Recommendation:** keep the candidate isolated. Do not merge it wholesale, enable production signing, or promise automatic failover. First reduce the 366-commit branch to a reviewable series of bounded PRs based on current `main`, then close the release gates below.

## Repository comparison

The candidate branch comparison reports:

- Base: `main` at `f109f038446c23d1dd847f69efe24579f70a7025`.
- Candidate: `work/reconcile-pqc-remote-signer-2026-12-10`.
- Ahead/behind: 366 / 0.
- The candidate adds or changes signer journal, signer protocol, signer client/service, HTTPS transport, witness service, witness client, consensus safety integration, CLI, tests, and an experimental Go witness subsystem.
- Other related remote-signer branches are divergent from current `main` and share older merge bases. They must not be merged independently without a dependency/ancestry map.

This size is not itself proof of bad code. It is, however, too broad for one safe review or one merge decision.

## What the candidate appears to implement

The source-level audit and inspected files support the following limited claims:

1. **CLI and identity validation:** strict option allowlists, duplicate/unknown option rejection, validator identity binding to Genesis, and TLS fingerprint configuration checks are documented as implemented.
2. **Local file boundary:** bounded reads, regular-file checks, private data-directory checks, symlink protections, and exclusive journal lock creation are present in the inspected implementation.
3. **Local anti-equivocation journal:** canonical proposal/vote envelope validation, intent-before-signing, durable local journal writes, and a high-water mark derived from validated journal records are present.
4. **Remote signer transport:** an HTTPS/mTLS client and server adapter exist, with fingerprint pinning and bounded request handling described in the audit.
5. **Witness API/service:** identity-scoped read/enroll/advance operations and generation/digest compare-and-set behavior are implemented in the service prototype.
6. **Local WAL prototype:** the audit records checksummed append-only frames, fsync-before-publish, deterministic replay, incomplete final-frame truncation, corruption rejection, and an exclusive process lock.
7. **Tests:** focused tests exist for journal behavior, CLI validation, HTTPS transport, witness service, WAL recovery, and selected consensus-safety integration paths.

These are local implementation claims. They do not establish a distributed quorum, Byzantine fault tolerance, multi-host linearizability, rollback resistance against restoration of all local state, or production key custody.

## Critical blockers

### P0 — no fresh quorum-backed startup reconciliation

The candidate audit explicitly marks the signer startup witness gate as not implemented. Before opening any signing listener, startup must fail closed unless it has reconciled:

- exact chain ID and Genesis hash;
- fully replay-verified chain tip and validator identity;
- node anti-double-sign safety journal;
- signer journal identity, generation, digest, and high-water mark;
- authenticated, fresh signer history;
- witness ownership epoch, generation, and journal digest;
- a verifiable quorum-backed witness receipt or commit proof;
- all configuration and trust-root versions used for the reconciliation.

A successful HTTPS response or locally recomputable receipt hash is not evidence of quorum commitment or freshness.

### P0 — no proven distributed witness consensus

The local WAL is a single-process persistence mechanism. It is not a replicated backend. The inspected audit says multi-host linearizability, snapshots, external anti-rollback, and failover remain unproven.

The proposed 3-of-4 witness group is an architectural target, not an implemented production quorum. Do not build an ad-hoc voting algorithm. Select a mature, reviewed BFT protocol and prove its quorum intersection, safety, liveness assumptions, membership-change process, and behavior under partition, equivocation, crash, and restore.

### P0 — witness metadata cannot fence a copied software key

An ownership epoch in a database cannot stop a former signer process that still possesses an exportable private key from signing offline. Automatic takeover or multi-host failover must remain disabled until the key boundary itself enforces fencing (for example, an HSM or remote key service that checks the current fencing token on every signature), or until the old signing capability is demonstrably disabled.

### P1 — enrollment and operator authorization ceremony

The service expects an authorization callback/create-if-absent behavior, but the audit says a real operator enrollment ceremony is not supplied. Define dual control, identity proofing, recovery, revocation, and audit evidence without placing operator secrets in source code or ordinary configuration.

### P1 — witness proof verification and trusted membership

The signer needs to verify a signed quorum commit proof against a pinned, versioned witness validator set. Define safe bootstrap, membership changes, key rotation, certificate expiry/revocation, trust-root recovery, and stale-height rejection. A deterministic receipt ID is only an identifier.

### P1 — crash and rollback across component boundaries

The local journal, witness CAS, signature operation, and response delivery are separate durability boundaries. Specify the exact intent/commit/result ordering and idempotency behavior. Add crash injection after every fsync, network request, witness commit, key operation, and response write. Restoring an old backup must not silently lower the authorized generation.

### P1 — experimental CometBFT/ABCI boundary

The candidate includes experimental Go witness/ABCI and light-client components. Keep this isolated from SmartNode chain consensus. Before considering it, require deterministic state-machine tests, proof verification, validator-set bootstrap, state-transfer/snapshot safety, and reproducible multi-process fault tests. The existence of source and tests is not proof that a four-node distributed witness cluster has passed those tests.

### P2 — operations and independent review

Still required: backup/restore runbooks, disk-full behavior, monitoring, alerting, incident response, certificate lifecycle, resource limits, dependency provenance, reproducible builds, and an independent review of the protocol and cryptographic/key-custody boundaries.

## Required implementation sequence

| Phase | Deliverable | Acceptance gate |
|---|---|---|
| A | Branch decomposition and clean rebase plan | Each PR has one bounded concern, current-main base, no unrelated history, and explicit rollback path |
| B | Signer startup reconciliation | Signing listener never opens without complete fresh reconciliation; all mismatch/stale/unavailable cases fail closed |
| C | Witness proof format and verifier | Canonical domain-separated encoding; quorum signatures; pinned versioned membership; wrong chain/height/hash/set rejected |
| D | Distributed witness prototype | Four independent processes/operators; selected BFT protocol; 3-of-4 behavior demonstrated under partitions and failures |
| E | Durable state transfer and rollback defense | Snapshot/WAL recovery is authenticated; older state cannot authorize signing; corruption and torn writes fail closed |
| F | Key custody and fencing | Old signer cannot sign after handoff; no timeout-only ownership transfer; key replacement and revocation tested |
| G | End-to-end fault campaign | Crash at every persistence/network boundary, delayed/replayed messages, equivocation, one/two replica outages, stale backups, disk-full |
| H | Independent review and staged Testnet trial | External protocol/security review, exact-head CI, multi-host Testnet evidence, operator runbooks, explicit owner approval |

## Minimum adversarial acceptance matrix

The implementation is not ready until tests prove all of the following:

- signer startup rejects missing, stale, unsigned, malformed, wrong-chain, wrong-validator, wrong-Genesis, or non-quorum witness evidence;
- local journal ahead of witness, witness ahead of local journal, and same-generation/different-digest states all halt signing;
- an exact retry returns the original durable result without incrementing state twice;
- conflicting retry, duplicate operation ID with changed payload, and stale compare-and-set are rejected;
- process crash before and after every durable boundary cannot cause a second signature for a conflicting proposal/vote;
- restoring an older journal, witness backup, node database, or combined snapshot cannot reduce the effective signing high-water mark;
- former signer process/key cannot sign after a completed ownership handoff;
- one witness replica outage preserves only the quorum-supported behavior; two unavailable replicas do not cause quorum downgrade;
- split-brain, equivocation, delayed responses, replayed receipts, and membership rotation cannot produce two accepted owners;
- all existing Testnet fixtures and consensus behavior remain unchanged.

## Merge and release policy

- Do not merge the 366-commit candidate branch as one unit.
- Do not cherry-pick isolated files without their protocol dependencies and tests.
- Do not enable the signer CLI for real validator keys.
- Do not advertise HSM-grade or distributed anti-rollback guarantees based on a local WAL or HTTPS adapter.
- Do not enable automatic failover while the validator key is exportable to the former host.
- Do not change SmartNode consensus, Testnet, Genesis, validator membership/weights/quorum, token economics, fees, EVM activation, VRF activation, PQC activation, or Mainnet parameters through this workstream.
- Keep ordinary node verification and gossip independent of witness availability; witness unavailability must halt new protected signing, not make invalid blocks valid or invalidate already committed history.

## Current conclusion

**Remote signer prototype:** substantial implementation exists on an isolated work branch.  
**Local journal/WAL controls:** implemented in prototype; require exact-head execution evidence and independent review.  
**Distributed witness quorum:** not proven.  
**Signer startup gate:** explicitly missing in the audit evidence.  
**Production key fencing:** not proven.  
**Production validator signing:** NOT APPROVED.  
**Mainnet readiness:** this workstream remains a launch blocker.

This document records a review gate only. It does not authorize a merge, production deployment, key migration, or change to owner-approved network/economic decisions.
