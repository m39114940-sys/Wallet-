# Witness CometBFT prototype: dependency and topology decision

**Date:** 2026-12-10  
**Status:** selected for disposable prototype only; not a production dependency approval.  
**Related:** `witness-abci-command-protocol-v1.md`

## Decision

Use **CometBFT v0.40.1** for the first isolated Witness consensus prototype, pinned to the exact release tag. Build with **Go 1.25.0**, matching the release's `go.mod` language/toolchain declaration. Do not use CometBFT `main`, floating tags, or an unpinned container image.

Rationale:
- The official CometBFT release page identifies v0.40.1 as a release dated 2026-12-05 and explicitly calls out important security fixes requiring coordinated upgrades.
- The exact v0.40.1 `go.mod` declares `go 1.25.0`.
- The official project describes CometBFT as deterministic state-machine replication and ABCI++ as the application interface. This matches the intended separation: CometBFT orders witness-control commands; SmartNode remains responsible for its own chain consensus.
- A release tag is preferable to `main` because the project explicitly advises using releases rather than depending on main.

References:
- https://github.com/cometbft/cometbft/releases/tag/v0.40.1
- https://raw.githubusercontent.com/cometbft/cometbft/v0.40.1/go.mod
- https://github.com/cometbft/cometbft

## Prototype topology

Use four validators with equal voting power and four separately configured node identities. For this equal-weight prototype, a strict two-thirds threshold requires three of four votes to commit. One Byzantine or unavailable validator can be tolerated for liveness/safety assumptions of the BFT protocol; two unavailable validators prevent a commit. Never lower the quorum to make progress during a partition.

The four processes may initially run on one developer machine only to validate process wiring and deterministic state-machine behavior. That setup is **not** evidence of independent fault domains, operator independence, secure key custody, or production decentralization. Before any operational claim, repeat with separate hosts and independently controlled credentials/network paths.

## Application boundary

The application implements only the deterministic Witness record state machine in the companion protocol document. It does not:
- import or invoke SmartNode consensus code;
- accept SmartNode blocks as valid or finalize them;
- store or access SmartNode validator private keys;
- derive witness voting power from SmartNode stake;
- modify SmartNode Genesis, validator membership, chain ID, economics, EVM, VRF, PQC activation, Testnet, or Mainnet settings.

The application must implement the exact CometBFT v0.40.1 ABCI interface. No API signatures are guessed in this decision record. The first code commit must compile against the pinned module, run the upstream example/integration pattern for that exact tag, and prove that all four replicas derive identical application hashes from the same committed command sequence.

## Storage and durability boundary

For the disposable local prototype, use an explicitly marked local database only to test application replay/restart. It is not an external anti-rollback anchor and cannot authorize production signing. Do not claim distributed durability from four CometBFT processes sharing one host or one disk.

A production backend requires independent failure domains, durable fsync/restore semantics, authenticated state transfer, snapshot verification, retention/checkpoint policy, and an external anti-rollback anchor outside the signer's rollback domain. Those are separate gates.

## Proof verification gate

The signer must not trust a JSON response from a CometBFT RPC endpoint as proof. Before integration, define and test a version-pinned verifier for:
- chain ID and committed height;
- block ID and commit signatures;
- validator-set hash and trusted validator-set transition;
- commit voting power threshold;
- application hash and transaction inclusion;
- witness application state/record commitment;
- freshness and rollback protection.

The trust root and validator-set update process must be pinned out of band. A receipt hash, RPC success, TLS authentication, or one node's claimed height is insufficient.

## Acceptance criteria for the prototype

1. Four independent CometBFT processes start from a reproducible local testnet configuration and exact v0.40.1 binary/module.
2. The application implements the pinned ABCI interface without floating dependencies.
3. Canonical command test vectors match the protocol document.
4. All four replicas derive identical application hashes after the same committed sequence.
5. Concurrent conflicting enrollment/advance commands produce one deterministic winner.
6. One stopped validator still permits commits with three equal-power validators.
7. Two stopped validators prevent commits; there is no fallback quorum or local bypass.
8. Partition/rejoin, delayed messages, process crash/restart and snapshot restore are exercised.
9. A stale or untrusted commit proof is rejected by a standalone verifier test.
10. No production signer integration, private-key use, or SmartNode consensus changes occur in this prototype stage.

## Explicit hold

This selection is not permission to deploy a witness network protecting real funds or validator keys. Do not enable signer startup gating until proof verification, durable external anti-rollback, independent operations, ownership fencing at the key boundary, and independent security review are complete.
