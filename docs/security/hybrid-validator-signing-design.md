# Hybrid validator signing design (proposal only)

Status: **design proposal; not implemented or activated**.

This document defines a safe integration boundary for Ed25519 + ML-DSA-65 validator signatures. It does not change consensus messages, validator-set state, key formats, Genesis, Testnet, Mainnet, or runtime signer behavior.

## 1. Security objective

A validator signature must be bound to one unambiguous consensus action, one chain, one validator identity, and one protocol/algorithm suite. The verifier accepts an action only when **both** required signatures validate over the exact same canonical message bytes.

The design is funds-first and fail-closed:

- Missing, malformed, invalid, unknown-version, or mismatched signatures reject the action.
- There is no implicit Ed25519-only fallback after hybrid activation.
- A signer timeout has an ambiguous outcome. It must not authorize a different request for the same anti-equivocation tuple.
- A persistence, anti-rollback, or required-witness failure disables signing; it must not be treated as permission to reset state.
- Hybrid support is not proof against every quantum, classical, implementation, endpoint, or supply-chain attack.

## 2. Canonical signing payload

Do not use ad-hoc string concatenation or ordinary JSON serialization as the cryptographic wire format. Define a versioned, length-delimited binary encoding with a single canonical encoder and independent decoder. Reject duplicate fields, unknown critical fields, non-canonical integer encodings, overlong values, and trailing bytes.

The payload fields are:

| Field | Constraint / purpose |
|---|---|
| domain | Fixed protocol domain, e.g. `SNN-CONSENSUS-HYBRID` |
| envelopeVersion | Exact supported integer version |
| chainId | Exact genesis chain identifier |
| protocolVersion | Consensus protocol version |
| algorithmSuite | Exact suite identifier, e.g. Ed25519+ML-DSA-65 |
| operation | Proposal, prevote, or precommit; no aliases |
| validatorId | Canonical validator identity |
| height | Positive bounded integer |
| round | Non-negative bounded integer |
| targetHash | Fixed-length block hash or explicitly encoded NIL |
| polkaRound | Proposal context only; explicit sentinel for absent proof |

Fields not applicable to an operation must be absent by schema, not silently defaulted. A proposal's polka proof is validated separately, but its `polkaRound` is bound into the proposal payload.

Both algorithms sign the **same exact payload bytes**. Do not sign a digest with one algorithm and raw bytes with the other. If a pre-hash construction is ever considered, it requires a separately versioned, reviewed protocol specification.

## 3. Signature envelope

The response envelope contains:

- canonical payload bytes (or an unambiguous payload encoding);
- payload hash for indexing only (not as a substitute for verifying the payload);
- suite and envelope versions;
- Ed25519 signature;
- ML-DSA-65 signature;
- key identifiers for both public keys;
- signer request identifier;
- response correlation identifier.

The verifier must reconstruct the canonical payload from the consensus action and local chain/validator-set state, compare it byte-for-byte with the supplied payload, then verify both signatures against the keys authorized for that validator and height. It must not trust signer-supplied identity, chain, height, operation, or key metadata.

## 4. Key binding and validator-set authorization

A validator identity must not be allowed to substitute an arbitrary ML-DSA key in a signature envelope.

Before hybrid signatures can count toward consensus, the validator-set state needs a reviewed key-binding record that binds:

- validator identity;
- Ed25519 public-key fingerprint;
- ML-DSA-65 public-key fingerprint;
- suite/version;
- activation height or epoch;
- optional retirement/revocation height;
- proof of possession for the ML-DSA key;
- authorization evidence for changing the validator's key binding.

The key-binding transition must itself be authenticated under the currently authorized validator identity and committed through an explicit, versioned validator-set transition. Key rotation must not retroactively authorize old signatures. No automatic address mapping or silent key migration is permitted.

This document does not choose the activation mechanism or modify validator-set state. Those are separate consensus/governance decisions and remain blockers.

## 5. Signer reservation and anti-equivocation

The current consensus helper accepts a string message via `sign(message, { signal })`. That interface alone does not carry the structured tuple required by a durable signer journal. A production adapter must pass a typed envelope whose canonical payload is independently recomputed by both the node and signer.

Before either private-key operation, the signer must durably reserve:

`(chainId, validatorId, height, round, operation)`

The reservation record also binds the exact canonical payload hash, suite, both key identifiers, and idempotency request ID.

Rules:

1. First valid request: persist reservation, flush file/device state, then sign.
2. Exact retry with same request ID and same payload: return the previously recorded result or safely complete the same operation.
3. Same tuple with a different payload, suite, or key binding: reject and preserve conflict evidence.
4. Timeout or lost response: treat completion as unknown; query/retry only the exact same request.
5. Journal write failure, corrupt journal, stale lock, or rollback suspicion: fail closed; no auto-reset or auto-unlock.
6. A node-side journal and signer-side journal must agree on the same canonical tuple and payload hash before signature use.

A local fsync-backed journal does not protect against an attacker who can restore both the chain database and journal to a coordinated old snapshot. Production signing therefore requires a separately selected anti-rollback trust anchor, such as hardware monotonic state or an independently operated witness/quorum. The trust anchor must be threat-modelled and independently reviewed; HSM non-exportability alone is insufficient.

## 6. Required signer API contract

The production-facing abstraction should be typed, not a bare string:

- `reserveAndSign(request)` accepts the versioned structured envelope.
- `requestId` is deterministically derived from the canonical tuple and payload hash.
- The signer recomputes the payload and request ID; it does not trust caller-provided hashes.
- The response echoes the request ID, tuple, payload hash, suite, and key IDs.
- The node checks every echoed field and verifies both signatures locally.
- Cancellation/timeout does not erase the durable reservation.
- No automatic local-signer fallback is allowed after remote-signer failure.

Transport authentication (for example mutually authenticated TLS), authorization, replay protection, rate limits, audit logs, secure key storage, backup/restore, and multi-host locking are separate required layers. A transport-agnostic envelope helper does not provide these properties.

## 7. Consensus integration invariants

- Proposal, prevote, and precommit use distinct operation domains.
- A proposal signature cannot be replayed as a vote; a prevote cannot be replayed as a precommit.
- The chain ID, validator identity, height, round, target, and suite are always bound.
- The existing >2/3 weighted commit rule and all current lock/polka rules remain unchanged by this proposal.
- A hybrid verification failure must occur before state mutation, sync side effects, or quorum accounting.
- A validator must not emit a hybrid signature until both durable reservations are established.
- Mixed legacy/hybrid acceptance requires an explicit height/epoch transition rule; per-message negotiation is forbidden.
- No consensus threshold or validator weight is inferred from signature algorithm choice.

## 8. Adversarial acceptance matrix

A future implementation must have deterministic tests proving rejection of:

- valid Ed25519 with missing, malformed, or invalid ML-DSA signature;
- valid ML-DSA with missing, malformed, or invalid Ed25519 signature;
- signatures over different payload bytes;
- wrong chain ID, protocol version, suite, validator, operation, height, round, target, or polka round;
- substituted, unbound, expired, or not-yet-active ML-DSA public key;
- unknown suite/version, duplicate fields, non-canonical encoding, oversized payload, and trailing bytes;
- Ed25519-only downgrade after hybrid activation;
- replay across chains, operations, heights, rounds, or validator identities;
- same-tuple conflicting payloads, concurrent requests, duplicate retries, and lost responses;
- crash before reservation, after reservation, between the two signature operations, and after signing but before response;
- process restart with valid, corrupt, missing, stale, or rolled-back journals;
- chain DB + journal coordinated rollback, witness outage, stale hardware counter, and signer failover;
- mTLS identity mismatch, unauthorized node, revoked signer, and transport replay.

Tests must exercise the real node-to-signer contract, not only isolated helper functions.

## 9. Staged implementation gates

1. **Contract-only tests:** implement canonical encoding/decoding and typed request/response validation in an isolated branch. No private keys and no runtime wiring.
2. **Cryptographic harness:** test Ed25519 and ML-DSA-65 over identical payload bytes using test keys only; include all negative vectors.
3. **Durable signer prototype:** integrate reservation/idempotency with the existing safety-journal model; test crashes, races, and ambiguous completion.
4. **Independent review:** cryptographic protocol review, implementation review, and threat-model review by reviewers independent of the implementer.
5. **Testnet-only opt-in:** only after an explicit migration and activation design, test mixed-version behavior, validator key registration, rollback, and recovery.
6. **Mainnet decision:** separate explicit approval after sustained Testnet evidence, external audit, operational runbooks, key recovery drills, and a rollback-safe activation plan.

No stage automatically authorizes the next. Do not merge, activate, migrate keys, or alter Genesis/Mainnet/Testnet settings as part of this proposal.

## 10. Current repository facts and blockers

- Consensus currently constructs Ed25519 proposal/vote messages as versioned strings in `chain/core.js`.
- `signValidatorMessage` in `chain/crypto.js` accepts a string and validates an Ed25519 signature locally.
- `ConsensusSafetyStore` in `node/consensus-safety.js` persists vote intents and locks, but its local journal alone is not an external anti-rollback anchor.
- The durable proposal-intent and remote signer protocol work described in PRs #125 and #126 remains separate and unmerged.
- The current PR #127 PQC work is a test/documentation harness, not consensus or wallet activation.

Consequently, production hybrid signing is **not ready**. The first implementation card should be contract-only canonical encoding and typed envelope tests, after the exact Stage A files from PR #126 and the durable journal APIs from PR #125 are inspected against their actual branch heads.


## 11. Stage 1 implementation snapshot (isolated; not activated)

The branch now contains an initial contract-only module:

- `node/hybrid-validator-envelope.js` exports a canonical binary encoder/decoder.
- The encoding uses the `SNNH` magic, a fixed envelope version, ordered length-delimited fields, fixed-width integer encodings, explicit NIL/hash target tagging, and operation-specific proposal context.
- The decoder rejects wrong versions/domains/suites, unknown or out-of-order tags, duplicate/trailing data, truncated fields, invalid UTF-8, invalid ranges, and non-canonical encodings by re-encoding and comparing the complete byte sequence.
- `tests/hybrid-validator-envelope.test.js` covers round trips and representative malformed/tampered inputs.

This is only an initial serialization contract. It does **not** yet implement signature envelopes, Ed25519/ML-DSA signing or verification, key binding, request reservation, anti-rollback, transport, or consensus integration. It is not imported by runtime code and cannot affect current network behavior.

**Verification status for the initial Stage 1 snapshot:** on commit `717dee5a34b5678e021b1704358033f2888e477d`, the repository Test suite (including `npm test`), OSV, CodeQL, and Semgrep workflows all completed successfully. This verifies that the repository CI passed for that snapshot; it does not establish protocol correctness or production security. Independent protocol review is still required before this encoding can be treated as a stable wire protocol.


### Stage 1 follow-up hardening

The decoder now checks the input byte length against the 4 KiB ceiling **before** making its defensive buffer copy, avoiding an unnecessary second allocation for oversized attacker-controlled inputs. Tests now construct a true duplicate first TLV field and assert the specific tag-order rejection, and include an oversized byte-array case.

The repository test workflow runs `npm test` for pull requests on Node.js 22. For the initial Stage 1 head `717dee5a34b5678e021b1704358033f2888e477d`, GitHub reported successful completion of the Test suite, OSV, CodeQL, and Semgrep workflows. A subsequent hardening commit rejects symbol-keyed and non-enumerable extra own properties; its CI result must be checked separately before treating that follow-up as verified.


## 12. Stage 2 signature-container snapshot (structural only)

A second isolated helper, `node/hybrid-signature-envelope.js`, now defines a bounded binary container for:
- the canonical Stage 1 payload bytes;
- a SHA-256 payload checksum (integrity/corruption detection only);
- a 32-byte Ed25519 public-key fingerprint identifier;
- a 64-byte Ed25519 signature slot;
- a 32-byte ML-DSA-65 public-key fingerprint identifier;
- a 3309-byte ML-DSA-65 signature slot.

The decoder enforces the fixed magic/version, exact total length, maximum payload size, payload checksum, and Stage 1 canonical payload validation. The encoder rejects unknown/missing fields, malformed fingerprint strings, and signatures with incorrect lengths.

**Critical limitation:** this helper does not verify either signature, does not prove either fingerprint is authorized for a validator, and does not prove that the two signature byte strings were actually produced by the named keys. Test fixtures use synthetic bytes. A valid container is not an authenticated consensus message. The checksum is not a digital signature and must never be treated as one.

The module is not imported by consensus, node, wallet, or network runtime code. No keys are generated or accessed, and no activation or migration is performed. Its wire format remains provisional pending independent protocol review.

CI for the Stage 2 head must complete before the new helper and tests are considered verified. Even successful CI would establish only structural behavior, not cryptographic security.


## 13. Stage 3 native dual-signature verification prototype

Added `node/hybrid-signature-verifier.js` as an isolated verifier using Node.js WebCrypto:
- imports a raw Ed25519 public key (32 bytes);
- imports an ML-DSA-65 `raw-public` key (1952 bytes);
- verifies the Ed25519 signature and ML-DSA-65 signature over the exact same canonical Stage 1 payload bytes;
- uses the fixed ML-DSA context `SNN-CONSENSUS-HYBRID-v1`;
- recomputes SHA-256 fingerprints of both supplied public keys and requires exact matches with the key identifiers carried in the envelope;
- returns true only when both signature verifications return true; all malformed input, unsupported algorithms, key import failures, or verification errors return false.

The test creates ephemeral Ed25519 and ML-DSA-65 keypairs and checks a valid pair, invalid Ed25519 signature, invalid ML-DSA-65 signature, wrong Ed25519 public key, altered canonical payload, malformed ML-DSA public-key length, and hostile object accessors/proxies. No test key is persisted.

The existing `.github/workflows/test.yml` now has a separate `hybrid-crypto` job running this test on Node.js 24.8.0. Node.js added WebCrypto ML-DSA support in 24.7.0, while non-empty ML-DSA contexts are supported from 24.8.0. The general project suite remains on Node.js 22; the dedicated job is therefore required for this cryptographic test.

**Important boundary:** matching a key fingerprint proves only that the supplied key matches the identifier in the envelope. It does not prove that the key is authorized for the validator ID or active at the relevant height. That authorization must be provided by a trusted validator-set/key-rotation registry and checked before consensus accepts a vote. This helper is not wired into consensus or network runtime and must not be treated as production activation.

CI status must be read from the exact latest commit before claiming this stage passed. The Node.js WebCrypto ML-DSA implementation is not a second independent implementation; the separate Bouncy Castle oracle on the PQC readiness branch remains useful for cross-implementation testing.


## 14. Stage 4 cross-implementation ML-DSA-65 interoperability harness

Added a test-only Java module under `tools/hybrid-interop` using Bouncy Castle 1.87, plus `scripts/hybrid-ml-dsa-bc-interop.mjs`. The dedicated CI job provisions Java 21 and runs the harness after the native Node.js signature tests.

The harness is bidirectional:
1. Bouncy Castle generates an ephemeral ML-DSA-65 keypair and signs the test message with the fixed protocol context; Node.js imports the SPKI public key and verifies that signature.
2. Node.js generates an ephemeral ML-DSA-65 keypair and signs the same test message/context; Bouncy Castle imports the SPKI public key and verifies that signature.
3. Both implementations must reject a signature when the context is changed; Bouncy Castle must also reject a modified message.

This is a test interoperability check, not a production key format decision. SPKI DER is used only as an exchange format for the test harness. The helper does not persist private keys or connect to consensus.

**Verification status:** CI run `47834214804` completed the dedicated `hybrid-crypto` job successfully on commit `ca8b4ac075f337489791582b063dc07ca974e78a`. Both native Node.js dual-signature tests and bidirectional Node/Bouncy Castle ML-DSA-65 interoperability passed, including wrong-context rejection by both implementations and modified-message rejection by Bouncy Castle. The complete general project test job was still running at the last check; Semgrep and CodeQL were also still running, while OSV completed successfully. The existing ACVP verifier on the separate PQC readiness branch remains a distinct NIST-vector check.
