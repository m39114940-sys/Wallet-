# VRF proposer selection: safety gate

**Status: NOT IMPLEMENTED / NOT ACTIVE.** Existing Testnet consensus is unchanged. Do not set a proposerSelection Genesis field; no such consensus rule is supported by this branch.

## Owner-approved direction

A future consensus version may require verifiable randomness for newly created networks, while preserving the current Testnet Genesis and proposer rule. This document records the safety conditions that must be met before that version can be implemented.

## Why the current VRF module cannot simply be wired into proposerFor

The repository's chain/vrf.js implements RFC 9381 ECVRF-EDWARDS25519-SHA512-TAI and has a reference-vector test. That is not, by itself, a complete leader-election protocol.

1. The current implementation uses variable-time JavaScript BigInt scalar arithmetic. It is not suitable for production secret-key operations without replacement by a constant-time, independently audited implementation.
2. The existing validator signing key must not silently be reused as a VRF key. A new consensus version needs a separately generated VRF keypair, an explicit public-key field committed by Genesis, and encrypted storage of the private VRF key.
3. A naive rule in which every validator proves a VRF output and is eligible only when that output maps back to its own identity is incorrect: it can produce zero eligible validators or multiple eligible validators in the same round. That can halt progress or allow conflicting proposals.
4. A proof must be bound to the chain ID, Genesis hash, height, round, protocol version, and validator identity. The proposal signature must bind the proof and all proposal fields.
5. Every honest node must derive the same single proposer from the same public data, including under message loss, equivocation, validator downtime, and adversarial withholding. A locally valid proof alone does not establish unique global eligibility.

## Required design before implementation

- Select a reviewed, constant-time VRF implementation with test vectors and dependency provenance; do not ship the current BigInt implementation as production cryptography.
- Specify a unique-leader protocol, not merely a VRF function. The protocol must define how one proposer is selected, how unavailable proposers are skipped, and how all nodes agree on the same order without requiring every validator to be online.
- Use distinct Ed25519 signing and VRF keypairs. Genesis must commit both public keys, reject duplicates and malformed encodings, and define key rotation only through a separately versioned rule.
- Define canonical byte encoding for the VRF input and the proposal signature domain. Reject missing, extra, stale, cross-chain, or replayed proofs.
- Add deterministic tests for all nodes independently selecting the same proposer, zero/multiple candidate cases, key mismatch, tampering, cross-chain replay, future-round abuse, equivocation, loss, restarts, and mixed-version rejection.
- Add multi-process integration tests using newly generated VRF-enabled Genesis files. Existing Testnet fixtures must remain byte-for-byte unchanged.
- Run the full CI suite and a long-running multi-node test before marking the version usable. Obtain an independent cryptographic review before Mainnet.

## Compatibility

- Current Testnet continues to use the existing deterministic proposerFor implementation.
- No existing Genesis, validator keyfile, block, signature, or state format is changed by this design note.
- A future VRF-enabled network must use a new explicit consensus version in Genesis. Nodes that do not support that exact version must reject it rather than silently falling back.
- Do not upgrade an existing network in place. Any transition needs a separately reviewed activation and migration protocol.

## Decision

The owner-approved direction is to require VRF only on newly created networks that explicitly opt into a future version. The version remains unavailable until the unique-leader protocol and cryptographic implementation pass the requirements above. This is an intentional safety stop, not a completed VRF fix.
