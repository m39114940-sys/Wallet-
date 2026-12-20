# Witness v2 implementation-readiness audit

Status: evidence-based review note; no protocol approval or production activation.
Reviewed PR head: 52a0eb1505e9659c84c8fdf2badaece7f3fe7de9.
Base: main at 46c7e0e3721a475dcfb25a561a5cc420da6992d9.

## Executive result

The v2 proposal is a useful design package, but it is not implementation-ready for production signing. The repository currently contains a deterministic vector generator and tests that validate vector construction. It does not yet contain a runtime v2 parser/verifier, durable v2 trust-state store, authority-local v2 issuer, transfer-ack verifier, or key-provider enforcement at the private-key boundary.

Keep production signing disabled. Keep v1 wire formats and signature domains frozen. Do not merge this proposal as if it closes Issues #206, #211, or #216.

## Findings grounded in current source

### 1. No runtime v2 verifier exists

The main-branch runtime verifier `node/witness-authority-state.js` accepts only `SNN-WITNESS-AUTHORITY-STATE-v1`, its v1 exact field set, and the v1 signature domain. The issuer `node/witness-authority-state-issuer.js` also constructs only v1 statements.

The v2 generator emits ownership records, provider attestations, authority statements, and transfer-related vectors, but there is no corresponding production/runtime v2 verification path in this PR.

**Consequence:** generated signatures and expected rejection labels are not proof that untrusted v2 bytes are rejected correctly.

### 2. The generator's canonicalizer is not yet the complete v2 parser contract

`scripts/generate-witness-v2-golden-vectors.mjs` has a compact deterministic serializer. It sorts keys with JavaScript string ordering and rejects unsafe integers and negative zero. However:

- it does not reject unpaired UTF-16 surrogates in strings or object keys;
- it serializes already-parsed JavaScript objects, so it cannot detect duplicate member names in original JSON bytes;
- it does not parse raw UTF-8 input or prove byte-for-byte equality between received bytes and canonical re-encoding;
- schema exact-field validation is not a general responsibility of this serializer and must be enforced by each typed verifier.

The existing v1 serializer in `node/witness-authority-receipts.js` rejects unpaired surrogate strings, but it accepts negative zero through `Number.isSafeInteger(-0)` and uses ordinary object parsing at its call boundary. Reusing it unchanged would therefore not satisfy every v2 rule.

**Consequence:** do not treat the current vector serializer, or the v1 serializer, as a complete v2 wire parser.

### 3. Current tests validate vector construction, not runtime rejection

`tests/witness-v2-vector-generator.test.js` checks deterministic generator output, canonical bytes for generated objects, digest calculations, and test-key signatures. Its negative cases establish that the generator can construct signed stale/conflicting fixtures and publish expected error-code labels.

They do not call a v2 runtime verifier with raw malformed bytes and assert those exact rejection codes. In particular, there is no demonstrated raw duplicate-key rejection, invalid UTF-8 rejection, unpaired-surrogate rejection, non-canonical-byte rejection, trust-set rotation rejection, or provider fence enforcement test at the key invocation boundary.

**Consequence:** the current suite is a fixture-quality suite, not a protocol conformance or security acceptance suite.

### 4. Ownership, provider, and transfer trust roots remain operationally unresolved

The proposal documents separate trust sets and rollback-resistant state, but still leaves operational choices open: initial enrollment ceremony, control-set transitions, provider key rotation/revocation, provider sequence anti-rollback, transfer-specific provider evidence, and operation-log watermark semantics.

**Consequence:** a runtime verifier cannot safely infer these values from the received envelope. They must be supplied by pinned local policy and durable state, with explicit lifecycle APIs and failure behavior.

### 5. A valid quorum cannot replace key-provider enforcement

The v2 proposal correctly requires the provider to atomically enforce owner/fence epochs and operation-ID idempotency at the exact private-key operation. The current repository evidence does not establish such enforcement at a production key provider.

**Consequence:** even a fully valid 3-of-4 v2 state quorum must not independently authorize a private-key operation.

## Required implementation sequence

| Order | Work item | Minimum acceptance evidence |
|---|---|---|
| 0 | Freeze remaining v2 schema decisions | Explicitly approved field semantics and lifecycle/trust ceremonies; no implicit defaults |
| 1 | Strict raw-byte parser and canonical encoder | Duplicate-key, invalid UTF-8, BOM, non-canonical bytes, unpaired surrogate, unsafe integer, negative zero, unknown field, and cross-language golden tests |
| 2 | Ownership-control record verifier | Exact schema, digest-without-digest-field, threshold signatures, pinned trust set, predecessor and control-sequence checks |
| 3 | Key-provider attestation verifier | Challenge and tuple binding, pinned provider key set, signature, exact epoch match, monotonic provider sequence |
| 4 | Authority-state v2 verifier and quorum | Exact v2 schema/domain, all ownership/provider bindings, per-authority anti-replay, duplicate identity rejection, authenticated fourth-authority conflict quarantine |
| 5 | Transfer acknowledgement verifier | Separate ownership threshold + provider evidence + 3-of-4 distinct acknowledgements + operation-log reconciliation + atomic persistence |
| 6 | Authority-local durable implementation | Independent primary/transaction per authority, crash/retry/concurrency tests, no shared signer-side DB pretending to be independent authorities |
| 7 | Key-provider fencing and idempotency | Atomic fence check in the same critical section as key use; exact retry returns same outcome; stale owner/fence rejected |
| 8 | Signer-boundary integration | Every signing entry point proves preflight, intent quorum, key-provider fence, result quorum, and durable checkpoints; fail closed |
| 9 | Independent security review | Separate implementation reproduces vectors; fault injection, rollback, split-brain, backup restore, equivocation, and transfer-race review |

## Required test taxonomy

Tests must distinguish these classes rather than accepting one generic rejection:

1. **Byte syntax:** malformed UTF-8, BOM, duplicate JSON keys, invalid escapes, unpaired surrogate, trailing bytes.
2. **Canonical encoding:** valid JSON whose bytes are not the exact canonical representation.
3. **Typed schema:** missing/unknown fields, wrong types, invalid ranges, invalid protocol/domain.
4. **Cryptographic validity:** digest mismatch, wrong key, invalid Ed25519 signature, duplicate/revoked/unknown key.
5. **Trust and lifecycle:** unpinned trust-set version, invalid old/new threshold transition, revoked provider/control key, invalid enrollment root.
6. **Freshness and ownership:** stale owner epoch, stale fence epoch, predecessor mismatch, sequence rollback, stale quorum.
7. **Quorum consistency:** duplicate authority, fewer than three, divergent authenticated fourth authority, wrong authority-set version.
8. **Persistence and execution:** crash at each commit boundary, retry after unknown outcome, concurrent transfer/sign, stale backup restore, provider idempotency, and enforcement at actual key use.

Negative semantic fixtures should be canonical, have recomputed digests, and carry valid test signatures whenever the intended rejection is authorization/state rather than malformed input.

## Scope and safety constraints

- This audit note changes no runtime behavior.
- Do not change v1 schemas, v1 domains, or historical verification.
- Do not add migrations or production key material in this documentation-only step.
- Do not enable signing, merge to `main`, alter Genesis, or activate Mainnet.
- Do not count design documents or generator-only tests as closure of Issues #206/#211/#216.

## Handoff

The next safe engineering card is a strict raw-byte parser/canonical-encoding implementation with independent tests, after the open encoding and schema decisions are explicitly frozen. It should be isolated from the v1 verifier and should not authorize signing. Runtime verifier work should follow only after the parser passes its adversarial byte-level suite.
