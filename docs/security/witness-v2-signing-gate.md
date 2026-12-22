# Witness v2 signing gate

**Status:** isolated prototype; still not approved for signer-runtime integration. The reviewed v2 signing path uses `node/witness-v2-signer-runtime.js` over the composed pipeline instead (see `docs/AUDIT-2026-12-17-gap-matrix.md` section 15).
**Module:** `node/witness-v2-signing-gate.js`. **Tests:** `tests/witness-v2-signing-gate.test.js`.
**Reference:** issue #239.

## Important integration finding

The current `WitnessV2SigningGate` API has an ordering defect for the real signing protocol:

- `authorize(operationId, { intent, result })` requires both authorizations before calling `journal.sign(message)`.
- A valid `SIGNATURE_RESULT` authorization is post-signature evidence. Its receipt expectation is derived from the exact signature bytes and signature digest.
- Therefore the result authorization cannot exist before the key invocation that creates the signature.

The unit tests inject verifier stubs and pass placeholder objects, so they prove the wrapper's in-memory state checks, not a realizable end-to-end signing order. The wrapper must **not** be placed in front of `RemoteValidatorSignerService` or described as enforcing the approved Witness v2 protocol.

## Correct protocol ordering already represented by the lower-level components

The intended sequence is:

1. Persist the stable operation ID and canonical request binding.
2. Complete reservations, fresh signed preflight, and the verified 3-of-4 INTENT transition.
3. Persist the INTENT quorum checkpoint.
4. Persist the key-invocation-started checkpoint, then invoke the key provider under the same operation ID and fence epoch.
5. Verify and durably persist the exact returned signature.
6. Derive and commit the 3-of-4 SIGNATURE_RESULT authorization from those exact signature bytes.
7. Persist the RESULT quorum checkpoint.
8. Release the signature only after the result quorum and durable checkpoint have both been verified.

The existing `node/witness-v2-key-invocation.js` component follows this ordering by calling its result-authorization dependency only after the key result has been verified and checkpointed. That component still depends on production-grade checkpoint storage and provider-side idempotency/fencing; its presence does not establish those deployment guarantees.

## Additional limitations of the prototype wrapper

- Its operation map, active operation, and unresolved marker are in-memory only. They do not survive process restart and cannot replace the durable operation checkpoint/recovery protocol.
- Its `resolve()` method is a local state transition, not proof that startup reconciliation authenticated durable signer, authority, and provider state.
- It delegates to the legacy journal and does not itself implement authority reservation, preflight, durable INTENT/RESULT receipts, or provider-side idempotency.
- The production import-boundary test intentionally keeps Witness v2 prototype modules out of the production signer graph.

## Required disposition

1. Do not compose this wrapper into the CLI in its current form.
2. Treat `node/witness-v2-key-invocation.js` plus the INTENT and RESULT authorization components as the protocol integration seam to review; do not bypass their checkpoint and recovery contracts.
3. Before runtime integration, define one durable orchestration API that accepts the consensus operation, obtains INTENT, invokes the key once, obtains RESULT, and returns the signature only after durable RESULT verification.
4. Add end-to-end tests against the actual signer journal/service path. Tests must prove that no key invocation occurs before INTENT and no signature is returned before RESULT.
5. Keep production signing disabled until independent authority stores, a rollback-resistant checkpoint trust domain, provider-side idempotency/fencing, crash/partition/restore tests, and independent security review are complete.

This document corrects the earlier integration suggestion: the current wrapper is **not** the CLI enforcement seam and must not be wired as-is. No Genesis, consensus, network activation, or token economics change is authorized by this finding.
