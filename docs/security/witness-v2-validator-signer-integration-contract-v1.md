# Witness v2 Validator Signer Integration Contract — Design v1

**Status:** integration design and acceptance contract. This is not a production implementation and does not authorize signing. Existing reference modules remain separate until every gate below is implemented and tested.

## 1. Current boundary

The repository currently contains:
- a local `ValidatorSignerJournal.signOne()` path that writes a local intent, calls `signMessage(preimage)`, stores the signature, and optionally advances a single anti-rollback Witness;
- separate Witness v2 INTENT and RESULT authorization helpers;
- a four-authority quorum coordinator and authority preflight;
- receipt verification and authority-local persistence components;
- a CLI compatibility gate that disables the legacy Witness v1 path by default in the draft runtime-gate change.

These parts are not yet one end-to-end signer. In particular:
- `signOne()` does not invoke Witness v2 INTENT and RESULT authorization;
- the provider contract is `signMessage(preimage)`, not an operation-bound idempotent/fenced call;
- checkpoint callbacks are interfaces, not proof of rollback resistance;
- the current local anti-rollback journal does not prove independent control of its own checkpoint backend;
- a generic 3-of-4 receipt quorum does not by itself enforce the community authority's mandatory role.

No production readiness claim follows from the presence of these modules.

## 2. Non-negotiable operation binding

Every protected signature must be derived from one immutable operation object created from trusted, finalized consensus context, not from HTTP request fields alone.

The canonical operation binds:
- chain ID and protocol version;
- validator public key and signer instance ID;
- operation ID, generated once and durably recorded before any network side effect;
- operation type (proposal, prevote, or precommit);
- consensus height, round, target hash, and exact message digest;
- pinned authority-set version and selected authority IDs;
- fence epoch / monotonic fence token;
- finalized validator snapshot and randomness transcript references where committee selection is enabled.

The operation ID is stable across retries and crash recovery. A retry with a new ID is a new signing operation and must never be used to resolve an unknown prior outcome.

The signer must reconstruct and validate the message from trusted consensus state. It must not trust caller-provided message digests, height/round, authority IDs, community-seat identity, or beacon output.

## 3. Required state machine

| State | Durable precondition | Permitted next action |
|---|---|---|
| `CREATED` | Operation ID and exact operation persisted by signer and external monotonic anchor | Reserve authorities |
| `RESERVED` | All four pinned authorities have durable, signed reservation receipts for the exact operation | Authority preflight |
| `PREFLIGHT_VERIFIED` | Fresh signed authority-state quorum; per-authority sequence high-water advanced with durable CAS | Request INTENT |
| `INTENT_QUORUM_COMMITTED` | Cryptographically verified, role-constrained quorum receipts and durable external checkpoint | Invoke key provider once |
| `KEY_CALL_STARTED` | Provider has atomically accepted operation ID, fence epoch, and exact message digest | Query/reconcile provider outcome |
| `KEY_RESULT_READY` | Provider has durable idempotent result for this exact operation | Submit RESULT |
| `RESULT_QUORUM_COMMITTED` | Same pinned authority set has cryptographically verified role-constrained RESULT quorum and durable checkpoint | Release exact signature bytes |
| `TERMINAL` | Result receipt, signature digest, and checkpoint are bound to the operation | Exact idempotent replay only |

No state may be skipped. A missing or ambiguous state must stop signing.

## 4. Witness INTENT requirements

Before private-key use:
1. Pin the four authority IDs, public keys, endpoints, authority-set version, and community authority ID for the full operation.
2. Obtain durable reservation receipts from all four pinned authorities. The reservations must bind the exact operation ID, request digest, message digest, consensus tuple, fence epoch, and authority-set version.
3. Run authority preflight against authenticated authority state. Verify signatures, challenges, identity, sequence, phase, and operation binding.
4. Persist each authority's high-water sequence using an atomic compare-and-swap operation backed by a rollback-resistant monotonic trust anchor.
5. Obtain signed INTENT receipts.
6. Verify every supplied receipt, including a conflicting fourth receipt. Never discard a conflicting valid receipt to manufacture a matching subset.
7. Enforce the community role: the valid INTENT quorum must contain the community authority and at least two other distinct pinned authorities. A generic 3-of-4 helper is insufficient.
8. Persist the exact receipts, authority-set version, expected result binding, and operation state to an independently controlled durable checkpoint.
9. Only then may the key provider be called.

If the community authority is absent, protected signing stops. A pre-elected standby may take over only through the separately finalized community succession transition. No silent 3-of-4 bypass.

## 5. Key-provider API contract

The existing `signMessage(preimage)` API is insufficient for production V2. The provider must expose an operation-bound contract equivalent to:

- `signOnce({ operationId, fenceEpoch, keyId, chainId, validatorPublicKey, messageDigest, message })`
- `getOperationStatus({ operationId, fenceEpoch, messageDigest })`

Required provider guarantees:
- atomically persist the first accepted operation ID, fence epoch, key identity, and message digest before signing;
- exact retries return the same signature bytes and operation receipt;
- same operation ID with a different digest, key, chain, or consensus tuple is rejected;
- lower or stale fence epochs are rejected at the key boundary, not merely by the caller;
- a higher fence cannot erase or re-sign an older unresolved operation;
- concurrent duplicate requests are serialized atomically;
- the provider exposes a verifiable status for UNKNOWN / IN_PROGRESS / SIGNED / REJECTED;
- signature bytes are never returned to an external caller before RESULT quorum completion;
- provider storage and backups have their own anti-rollback controls and independent administrative domain.

A software callback wrapper around `signMessage` does not satisfy these guarantees. A database record that can be restored by the same administrator is not an independent monotonic anchor.

## 6. RESULT requirements and signature release

After the provider returns a signature:
1. Verify the signature locally against the exact message and configured public key.
2. Persist a provider operation receipt and signature digest, not an unauthenticated caller claim.
3. Construct RESULT from the verified INTENT evidence and exact signature bytes. Never accept a caller-supplied result digest as authoritative.
4. Submit RESULT to the same pinned authority set and enforce the same community + two-other-authorities role constraint.
5. Verify every returned receipt and reject conflicting evidence.
6. Persist the terminal RESULT certificate and operation checkpoint to the independent monotonic anchor.
7. Re-read the durable terminal checkpoint and verify it matches the exact operation, result digest, authority-set version, and required authority IDs.
8. Only then release the exact signature bytes to the consensus caller.

A local file write, one authority receipt, a timeout, or a provider response alone is never sufficient to release a signature.

## 7. Crash and unknown-outcome recovery

Recovery must use the same operation ID, fence epoch, key identity, message digest, and authority-set version.

| Crash point | Recovery rule |
|---|---|
| Before durable CREATED | No network request or key call may have occurred; create a new operation only after proving absence |
| After CREATED, before reservations | Resume exact reservations or safely abort under a finalized policy |
| During reservations/preflight | Query all pinned authorities; do not generate a new operation ID |
| After INTENT quorum, before key call | Re-verify stored receipts and external checkpoint, then call `signOnce` with the same ID |
| During key call / timeout | Query provider status; never issue a fresh operation ID or an unbound second sign call |
| Provider says SIGNED, local process crashed | Retrieve the same signature for the same operation through authenticated recovery, then continue RESULT |
| After signature, before RESULT | Keep signature quarantined; resume RESULT with the same exact bytes and authority set |
| RESULT submitted, response unknown | Query/replay exact RESULT using same operation; verify saved receipts |
| RESULT committed, before response | Re-verify terminal checkpoint and return the same signature bytes |
| Local journal or anchor mismatch | Halt and require audited recovery; never reset, recreate, or lower a high-water mark |

If the provider cannot prove whether a call happened, the operation remains unresolved and the signer halts. Availability loss is preferable to equivocation.

## 8. Independent rollback-resistant state

At least three distinct state domains must be considered:
1. signer operation journal;
2. each Witness authority's own audit/state store;
3. key provider's operation/fence ledger.

A fourth independent trust anchor must attest the monotonic checkpoint history across these domains. It must not share:
- the same database superuser;
- the same cloud account or organization administrator;
- the same backup/restore credentials;
- the same host or storage rollback domain;
- the same signing key or recovery secret.

A PostgreSQL CAS is necessary for concurrency but not sufficient against its superuser or restored backup. Required design options include hardware monotonic counters, independently administered transparency checkpoints, or a separately operated quorum-backed anchor. The selected design must be threat-modeled and tested for rollback, fork, stale replica, split-brain, and administrator collusion.

## 9. Authority set changes and community succession

The authority-set version and all public keys are frozen from operation creation through terminal RESULT. A succession event cannot change the committee for an in-flight operation.

The next authority set becomes active only after:
- finalized failure evidence;
- finalized transition certificate;
- next epoch boundary;
- pre-elected standby key-possession and durable-recovery proof;
- zero unresolved operations under the old authority set;
- atomic version transition in finalized consensus state.

No local score, missed packet, timeout, or single operator's assertion may activate a replacement.

## 10. Required adversarial tests

### State and key-boundary tests
- same operation ID / same digest concurrently submitted from two processes;
- same operation ID with different digest, chain, key, height, round, or target;
- stale fence, lower fence, duplicate fence, fence rollover;
- provider crash before persistence, after persistence, during signature, and after signature;
- provider restore from stale backup and database administrator rollback;
- signature withheld until RESULT quorum, including after every injected crash point.

### Witness and network tests
- all 4 receipts; each possible 3-of-4 subset; 2-of-4 failure;
- community missing, community equivocation, community plus one other only;
- conflicting fourth receipt never discarded;
- delayed, duplicate, reordered, replayed, malformed, and wrong-epoch receipts;
- authority database rollback, audit-chain tampering, CAS race, stale replica;
- partition during reservation, preflight, INTENT, key call, and RESULT;
- old authority set attempting to sign after finalized succession.

### End-to-end acceptance
- crash after every durable transition and every network side effect;
- independently replay all public receipts and state transitions from a clean node;
- prove no raw signature escapes before terminal RESULT;
- prove every retry is byte-identical and operation-ID stable;
- verify all nodes reject a lower fence or old authority-set version;
- run cross-implementation verification and independent security review.

## 11. Implementation sequence

1. Define the provider idempotency/fencing API and a test double that enforces it atomically.
2. Define a concrete external monotonic checkpoint backend and its administrative trust boundaries.
3. Build one signer orchestration state machine around the existing V2 authorization helpers.
4. Add mandatory community-role checks to both INTENT and RESULT authorization.
5. Bind authority-set snapshots and finalized beacon/snapshot evidence into the operation.
6. Integrate recovery and startup reconciliation; keep legacy path disabled.
7. Run fault-injection and adversarial tests, then independent review.
8. Only after all release gates pass, consider enabling the V2 runtime. Never enable V1 as an automatic fallback.

## 12. Explicit non-changes

This design does not change:
- validator-weight quorum (>2/3);
- four Witness authorities or the community role;
- any stake, slashing, reputation thresholds, rewards, fees, or reserve ratios;
- Genesis, Testnet, Mainnet, or EVM state;
- validator committee size or randomness algorithm;
- any existing production signing behavior.

**Release gate:** no production signer integration until the provider boundary, independent monotonic anchor, community role enforcement, and every crash-recovery test are implemented and independently reviewed.
