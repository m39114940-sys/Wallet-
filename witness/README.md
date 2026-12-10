# Witness prototype codec

This module is an isolated, non-production protocol codec. It does not run a Witness ABCI application, validate operator authorization proofs, persist replicated state, or authorize signer operations.

Pinned prototype toolchain: Go 1.25.0. The planned ABCI integration target is CometBFT v0.40.1 (see the prototype decision document). The codec module intentionally has no CometBFT import yet, so its tests remain dependency-free.

Run the codec tests from this directory:

```sh
go mod download
go test ./...
```

The Go and JavaScript implementations share fixed byte-level golden vectors. A passing codec test proves only byte-format agreement; it does not prove consensus safety, proof verification, storage durability, or production readiness.
