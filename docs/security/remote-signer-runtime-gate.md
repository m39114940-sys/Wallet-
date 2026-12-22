# Remote signer security mode

## Default behavior

The remote signer CLI refuses to start unless the operator explicitly supplies
one of two signing modes. `--witness-v2-module <path>` loads an operator-supplied
module that constructs the four-authority INTENT/key gates; the CLI composes
them with the durable startup-evidence gate (`node/signer-startup-evidence-gate.js`
over `node/signer-evidence-file-store.js`), the durable checkpoint/replay store
(`node/witness-v2-file-checkpoint-store.js`), and the composed INTENT → key
invocation → RESULT pipeline (`node/witness-v2-signing-pipeline.js`). Every
signature is refused until startup evidence is durable, durable state integrity
passes, and a repeated height/round/operation tuple is rejected.

`--allow-legacy-witness-v1` selects the legacy single-witness
`advance/updateDigest` path. It is only available when `NODE_ENV=test`, is
refused in production, and cannot be combined with `--witness-v2-module`. This
remains a temporary fail-closed interlock until the v2 deployment prerequisites
below are satisfied.

## Legacy compatibility override

`--allow-legacy-witness-v1` exists only to preserve controlled development and
test deployments while the v2 runtime adapter is being implemented. It is not
a production-security approval. Operators must not interpret a successful
legacy startup reconciliation, TLS setup, or local journal check as evidence
that four independent authorities, rollback-resistant state, or
provider-enforced idempotency/fencing are present.

## Exit criteria for removing the override

The v2 runtime path is now implemented and tested, but the override is removed
only after all of the following are implemented and verified together:

1. The actual `ValidatorSignerJournal.signOne()` production path constructs a
   canonical v2 operation from trusted consensus context, obtains and verifies
   the operation-bound distributed randomness proof, derives the same committee
   from the finalized eligible-authority snapshot on every node, and requires
   that committee profile's threshold (initial profiles: 3/4 or 5/7) before key use.
2. The key provider enforces operation-ID idempotency and a monotonic fence at
   the key boundary, with safe status reconciliation for unknown outcomes.
3. The exact signature bytes are withheld until the same selected committee's
   required signed RESULT quorum is durably committed.
4. The v2 operation/checkpoint store is backed by a concrete independently
   operated rollback-resistant monotonic anchor; ordinary local files or
   restorable database backups are insufficient.
5. Crash, timeout, stale-replica, equivocation, CAS-race, old-backup restore,
   beacon bias/withholding, operation-ID grinding, stale registry, duplicate
   member, and quorum-downgrade fault-injection tests pass in CI.
6. Deployment evidence establishes that selected authorities are operationally
   independent (operators, credentials, storage, network identities, and backup
   domains), and the network-wide admission process resists Sybil concentration.

This interlock reduces accidental use of the incomplete legacy path. It does
not itself implement Witness v2 or prove production readiness.
