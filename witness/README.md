# Witness prototype codec

This module contains the isolated, non-production Witness protocol codecs and a deliberately disabled CometBFT ABCI interface scaffold. The scaffold accepts only empty proposals and rejects every transaction; it is not a functioning Witness network. The module does not validate operator authorization proofs, persist replicated state, or authorize signer operations.

Pinned prototype toolchain: Go 1.25.0. The ABCI interface scaffold is compiled against CometBFT v0.40.1 (see the prototype decision document). The Go module pins that exact release.

Run the codec tests from this directory:

```sh
go mod download
go test ./...
```

The Go and JavaScript implementations share fixed byte-level golden vectors. The disabled ABCI scaffold is an API-conformance and fail-closed smoke layer only. Passing tests do not prove four-node consensus safety, proof verification, storage durability, or production readiness.
