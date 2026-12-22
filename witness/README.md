# Witness prototype codec

This module contains isolated, non-production Witness protocol codecs, a deliberately disabled ABCI scaffold, and an opt-in experimental CometBFT v0.40.1 application backed by a local block WAL. The disabled scaffold accepts only empty proposals and rejects every transaction. The experimental app is not selected by the production node, is not a replicated Witness network, and must not authorize real signer operations.

Pinned prototype toolchain: Go 1.25.0. The ABCI interface scaffold is compiled against CometBFT v0.40.1 (see the prototype decision document). The Go module pins that exact release.

Run the codec tests from this directory:

```sh
go mod tidy
go test ./...
```

The Go and JavaScript implementations share fixed byte-level golden vectors for command bodies, startup reconciliation digests, and v2/v3 record inclusion proofs. The disabled ABCI scaffold is an API-conformance and fail-closed smoke layer only. `commit_proof.go` verifies one signed header/commit against an explicitly supplied trusted static validator set, including the strict greater-than-two-thirds certificate. `commit_proof_envelope.go` defines a bounded, canonical JSON v1 transport with strict duplicate/unknown/trailing-field rejection and round-trip tests. These Go components reject validator-set changes and do not bootstrap trust or implement a light-client update chain; the Node signer does not yet consume this envelope. A separate fail-closed Node wrapper delegates LightBlock update verification to the upstream CometBFT/tendermint-rs 0.40.1 WASM light client; it requires an explicit trusted LightBlock and caller-supplied trust/freshness options. The v3 startup gate now requires its provider callback to verify the LightBlock update against an independently pinned trust anchor, but no production provider is supplied. Passing tests do not prove multi-host consensus safety, production proof distribution, storage durability, or production readiness.

## State-machine boundary

`state_machine.go` is a deterministic transition reference. It covers ENROLL, ADVANCE, TRANSFER, REVOKE, CHALLENGE (tag 6), and RECONCILE (tag 7); RECOVER is always rejected. Schema v1/v2 record encodings remain unchanged and readable. RECONCILE creates schema v3, committing a 32-byte startup reconciliation digest into canonical record bytes and the Merkle AppHash. Any later transition invalidates that digest; legacy v1/v2 records cannot authorize the v3 startup gate. It requires an injected `AuthorizationVerifier` and ships no production authority policy. Operation-ID conflicts are retained as committed audit evidence, while accepted operation history is retained for exact idempotent retries. `durable_store.go` adds a single-process append-only command WAL. `block_store.go` adds a separate single-process block-batch WAL: each committed height is one checksummed frame, fsynced before state publication, with deterministic replay, torn-tail truncation and complete-frame corruption rejection. Both are local persistence prototypes only, not replicated databases or anti-rollback anchors. The block WAL also has a 256 MiB hard cap and fails closed pending checkpoint/retention support. A process crash may leave a stale `.lock` file that requires operator inspection before removal.

The experimental ABCI app stages a candidate state in FinalizeBlock and returns its AppHash without persisting it; Commit then appends one complete block frame and fsyncs before publishing the committed state. `TestFourNodeCometBFTNetworkConvergesAndToleratesOneUnavailableValidator` runs four local CometBFT nodes with separate application WALs and disposable test identities: it checks matching application roots after transactions, continued commits with three of four validators, and a halt in height advancement with only two of four validators. This is an in-process localhost integration test; it is not a four-host deployment, a partition/Byzantine test, or production signer authorization. An exact replay of the already committed height/block ID/transaction batch reproduces the persisted transaction results and permits exactly one paired idempotent Commit acknowledgement; a standalone or duplicate Commit without a matching FinalizeBlock remains rejected. CometBFT v0.40.1 returns AppHash from FinalizeBlock; Commit is the durable-commit acknowledgement and returns RetainHeight, not AppHash. The production runtime still selects only DisabledABCIApplication. The WAL has no snapshot/compaction, authenticated state transfer, external anti-rollback anchor, or multi-host replication. The ABCI implementation remains `DisabledABCIApplication`, which accepts only empty proposals and rejects all transactions. Do not use this package to protect real validator keys or funds.


## Local WAL filesystem requirements

The reference WAL openers reject symlinked/non-directory path ancestors, require the
final data directory to be owned by the current OS user and not group/world writable,
and require existing WAL files and lock files to be private regular files owned by
that user. Shared writable ancestors are accepted only when they have the sticky bit
(for example, a private child directory under `/tmp`). On platforms where the
reference backend cannot verify file ownership, opening fails closed.

Use a dedicated directory with mode `0700` and WAL/lock files with mode `0600`.
Do not place the WAL in a shared project directory, network share, cloud-synced folder,
or a directory writable by other users. If a process crashes and leaves a lock file,
inspect the process and WAL state before removing the stale lock; never remove it
automatically on startup.

These checks are defense-in-depth, not a complete hostile-local-user boundary:
path checks and open operations are not implemented with descriptor-relative
`openat2`/directory handles, so ancestor-directory replacement races are not fully
eliminated. They also do not prevent a privileged administrator or storage operator
from restoring an older complete WAL copy. A local WAL therefore remains unsuitable
as an external monotonic anti-rollback anchor, replicated quorum, or production
key-authorization boundary. Keep production signing disabled until those independent
trust and recovery mechanisms are implemented and reviewed.
