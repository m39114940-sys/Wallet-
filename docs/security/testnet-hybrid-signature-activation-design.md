# Testnet hybrid signature activation — design for review

**Status:** design proposal for review. **Not approved. Nothing in this document is activated.**
**Scope:** Testnet only. Mainnet, Genesis of any live network, and the current Ed25519 rules are out of scope.
**Prerequisite reading:** `post-quantum-readiness.md`, `hybrid-validator-signing-design.md`, `hybrid-validator-key-registry-proposal.md`.

## 1. Why this document exists

The owner chose hybrid (Ed25519 + ML-DSA-65) signatures on Testnet as the target. The readiness and signing documents require, before any activation, an explicit activation design, key registration and recovery procedures, and owner approval. This document provides the first two as a draft for review. It does not authorize the activation itself.

## 2. Current state, verified in the repository

- Consensus proposal and vote messages are versioned strings signed with Ed25519 (`chain/core.js`, `chain/crypto.js` `signValidatorMessage`).
- Transactions are signed with Ed25519 through WebCrypto.
- Genesis accepts an optional `rules` field. The only accepted value is `hybrid-v1`, which adds a proof-of-work check. Any other value is rejected (`validateGenesis`). Absent `rules` keeps the current Testnet genesis hash unchanged.
- `node/hybrid-validator-envelope.js`, `node/hybrid-signature-envelope.js`, `node/hybrid-signature-verifier.js`, and `node/hybrid-key-registry.js` are isolated. The production-isolation guard in `tests/pqc-activation-guard.test.js` forbids any production entry point from importing them.
- The dual-signature verifier and key-authorization check are implemented and tested. They are not wired into consensus, the wallet, or the signer.
- ML-DSA-65 is available through Node's WebCrypto only on Node 24.8.0 and later. Node 22 does not expose it (`pqc-runtime-probe-report.md`). The project's engine requirement is `>=20`, and the main test job runs on Node 22.
- Measured ML-DSA-65 signature size is 3,309 bytes, against 64 bytes for Ed25519. Block, mempool, and propagation impact is not yet measured.

## 3. Blockers that must be cleared first

| Blocker | Status |
|---|---|
| Durable proposal-intent persistence across restart | **On `main`** (`recordProposal` and `getProposal` with tests). PR #125 is a superseded, older copy and is closed. |
| Strict remote validator signer protocol and plan | **On `main`** (`node/validator-signer-protocol.js`, merged through #220). |
| Key authorization against finalized state | Isolated check only; no state source wired |
| Proof of possession for both keys | Not specified or implemented |
| Key-ID framing and canonical public-key encoding | Open decision |
| Validator-set and key-epoch binding to stake changes | Open decision |
| Signer anti-equivocation with durable reservation | Not implemented on the hybrid path |
| Node runtime matrix (ML-DSA needs Node 24.8+) | Not decided; engine range unchanged |
| Block and mempool size and timing measurements | Not measured |
| Independent cryptographic and protocol review | Not performed |
| Owner approval for any Testnet activation | Not given in writing |

Until the first six rows are closed, no code path may produce or accept a hybrid signature on any network.

## 4. Proposed activation mechanism

Use the existing rules mechanism rather than a new flag:

1. **New rules identifier**, for example `hybrid-sig-v1`, added to `validateGenesis` only as a new, separately reviewed branch. Today it is rejected, and the guard test asserts that.
2. **New Testnet genesis.** Activation by a new genesis avoids changing the hash of the existing Testnet genesis. It means a fresh Testnet chain, not an in-place upgrade of the current one.
3. **In-place activation by height** is **not designed** here. It would require a governed upgrade rule, a migration of validator records, and mixed-version tests. It is listed as a separate later decision.
4. **Scope of the signed messages:** proposals and votes first, with transactions in a later step. Each is domain-separated and bound to chain ID, operation, protocol version, height, round, and the key epoch.
5. **No fallback.** A hybrid message that fails either signature is rejected. Ed25519-only acceptance under a hybrid rule is never permitted.

## 5. Staged plan for Testnet

**T0. Decisions (owner).** Choose the rules identifier, the new-genesis strategy, the Node runtime minimum for Testnet validators, and the emergency revocation authority. Record them in `owner-decisions.md`.

**T1. Close the blockers in §3.** Specify key-ID framing and proof of possession as reviewed documents. Re-open or replace the durable signer work. Add state-root or finalized-state registry access.

**T2. Isolated end-to-end harness.** Run a multi-validator local network where proposals and votes carry hybrid envelopes, with all verification in test code only. Include restart, duplicate, conflicting, and mismatched-epoch cases.

**T3. Measurements.** Record block size, mempool growth, vote propagation, and validator signing latency on low-end and server hardware, against the Ed25519 baseline.

**T4. Independent review.** Cryptographic review of the combiner, encodings, and proof of possession. Protocol review of activation and recovery. No unresolved critical or high findings.

**T5. Testnet-only opt-in.** Enable the new rules in a new Testnet genesis run by volunteers. Test mixed-version failure, key rotation, revocation, and rollback to a fresh chain.

**T6. Mainnet.** Not covered. Requires a separate approval after sustained Testnet evidence and an external audit.

No stage authorizes the next by itself.

## 6. Rollback and failure behavior

- If a hybrid message fails verification, the node rejects it and reports a coded error. It does not downgrade.
- If registry state is missing or inconsistent, the node halts finality for that validator rather than guessing (per the key-registry proposal).
- Rollback of a Testnet run means returning to the last Ed25519 genesis. The hybrid chain is not merged back.
- Key revocation follows the emergency procedure, which still needs a governed authority and threshold (open decision).

## 7. Owner decisions

**Recorded 2026-12-16 (approved by the owner):**

1. **Approved** this design as the basis for T1. Activation is still not authorized.
2. **Approved** the rules identifier `hybrid-sig-v1` and a new Testnet genesis. The current Testnet is not upgraded in place.
3. **Approved** Node 24.8 or later as the minimum for validators on the new Testnet only. The engine range `>=20` and the current Testnet remain unchanged.
4. **Approved**, then resolved by verification: reopening PR #125 to merge its security part. Checking it against `main` showed that its security work is already on `main` in a newer form, and PR #125 was about 212 commits behind. PR #125 is now closed as superseded, and nothing was merged from it. PR #126 needs no action because its protocol is on `main`.
5. **Deferred:** naming independent reviewers for T4.
6. **Deferred:** emergency revocation authority and threshold.

**Work products for T1 (proposed, not implemented):**
- `hybrid-key-id-framing-v1.md`: canonical key bytes and identifier construction.
- `hybrid-proof-of-possession-v1.md`: challenge, signing contexts, verification, and replay protection.

**Note on the current prototype:** the identifier used in `hybrid-signature-verifier.js` does not follow framing v1. It must be replaced before the verifier is wired anywhere.

## 8. What this document does not do

It changes no code, no test, no Genesis, no engine requirement, and no CI workflow. It does not enable hybrid signatures, ML-KEM transport, or any post-quantum algorithm on any network. It does not claim that the project is quantum-resistant today.
