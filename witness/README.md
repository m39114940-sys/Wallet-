# Witness prototype codec

This module is an isolated, non-production protocol codec. It does not run a Witness ABCI application, validate operator authorization proofs, persist replicated state, or authorize signer operations.

Pinned prototype toolchain: Go 1.25.0. Pinned CometBFT module: v0.40.1.

Run the codec tests from this directory:

```sh
go test ./...
```

The Go and JavaScript implementations share fixed byte-level golden vectors. A passing codec test proves only byte-format agreement; it does not prove consensus safety, proof verification, storage durability, or production readiness.
