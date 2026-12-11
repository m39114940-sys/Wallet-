# Witness prototype codec

This module contains the isolated, non-production Witness protocol codecs and a deliberately disabled CometBFT ABCI interface scaffold. The scaffold accepts only empty proposals and rejects every transaction; it is not a functioning Witness network. The module does not validate operator authorization proofs, persist replicated state, or authorize signer operations.

Pinned prototype toolchain: Go 1.25.0. The ABCI interface scaffold is compiled against CometBFT v0.40.1 (see the prototype decision document). The Go module pins that exact release.

Run the codec tests from this directory:

```sh
go mod tidy
go test ./...
```

The Go and JavaScript implementations share fixed byte-level golden vectors. The disabled ABCI scaffold is an API-conformance and fail-closed smoke layer only. Passing tests do not prove four-node consensus safety, proof verification, storage durability, or production readiness.

## State-machine boundary

`state_machine.go` is a deterministic transition reference. It covers ENROLL, ADVANCE, TRANSFER and REVOKE; RECOVER is always rejected. It requires an injected `AuthorizationVerifier` and ships no production authority policy. Operation-ID conflicts are retained as committed audit evidence, while accepted operation history is retained for exact idempotent retries. `durable_store.go` adds a single-process append-only command WAL. `block_store.go` adds a separate single-process block-batch WAL: each committed height is one checksummed frame, fsynced before state publication, with deterministic replay, torn-tail truncation and complete-frame corruption rejection. Both are local persistence prototypes only, not replicated databases or anti-rollback anchors. The block WAL also has a 256 MiB hard cap and fails closed pending checkpoint/retention support. A process crash may leave a stale `.lock` file that requires operator inspection before removal.

The block WAL is not yet wired into the CometBFT ABCI application. The v0.40.1 contract returns AppHash from FinalizeBlock; Commit is the durable-commit acknowledgement and returns RetainHeight, not AppHash. The WAL has no snapshot/compaction, authenticated state transfer, external anti-rollback anchor, or multi-host replication. The ABCI implementation remains `DisabledABCIApplication`, which accepts only empty proposals and rejects all transactions. Do not use this package to protect real validator keys or funds.
