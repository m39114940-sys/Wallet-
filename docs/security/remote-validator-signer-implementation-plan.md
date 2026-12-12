# Production remote validator signer — implementation plan

**Status:** prototype implementation integrated in PR #183; not production-ready. This document records the remaining gates.
**Tracking:** Issue #124.
**Base inspected:** `main` at `cc331063a309477ffb167b1c915c20c455d38882`.

## 1. Current repository facts

- `Consensus` accepts an asynchronous signer callback and locally verifies every returned Ed25519 signature before gossip.
- The legacy local-key CLI path still decrypts its encrypted validator keyfile inside the node process.
- On the PR #182 branch, opt-in remote mode instead loads the validator's Genesis-registered node TLS identity and a separate signer-client TLS identity, then injects `createRemoteValidatorSignerClient()` into `ChainNode`. It does not read or decrypt `--validator-key` in remote mode, and the two modes are mutually exclusive.
- Remote mode requires an explicit signer CA and server SPKI fingerprint; Consensus verifies each returned signature locally.
- `node/tls.js` already provides TLS 1.3-only HTTPS, mutual client certificates, SPKI fingerprint pinning, bounded response bytes, and request timeouts for node-to-node traffic.
- `node/validator-signer-journal.js` is integrated as the remote service's durable backend on this branch, but remains a local, single-process journal. It is not a multi-host lock or rollback witness.
- The journal accepts an injected asynchronous `signMessage(preimage)` callback and verifies the returned Ed25519 signature before persisting it. `node/signer-cli.js` now has mutually exclusive software-keyfile and trusted provider-module modes. Provider mode accepts `--provider-module` plus a Genesis-matching `--validator-public-key`, invokes the module's `createSignerProvider({ chainId, validator, genesis })`, and requires `{ publicKey, signMessage(preimage), close? }`. It does not read `--validator-key` or require `SNN_VALIDATOR_PASSPHRASE` in provider mode. The provider module is trusted executable code loaded in the signer process; it must be protected from modification and is not sandboxed. This is an adapter contract, not an HSM, PKCS#11, or OS-keystore implementation.
- `node/signer-cli.js` starts one isolated signer service for one validator. Software mode validates an encrypted validator keyfile and proves its key matches Genesis. Provider mode verifies the configured public key is in Genesis and performs a startup signing challenge through the provider. Both modes require a separate TLS server identity, explicit client CA, and explicit client SPKI allowlist.
- `node/tools.js validator-node-identity` provisions a node identity using the Genesis-registered validator peer TLS certificate but a distinct node Ed25519 identity. The output identity contains no validator consensus private key; the provisioning step must be run offline because it decrypts the validator keyfile temporarily.
- `node/tools.js signer-identity` creates separate TLS identities for signer clients and the signer server. Its public certificate is emitted for explicit CA trust setup.
- The repository has no third-party runtime dependency requirement for this work; Node's built-in `https`, `tls`, and `crypto` are sufficient for the transport layer.
- The current node startup and legacy encrypted keyfile path must remain available for development/test compatibility, but production remote-signer mode must not load or decrypt the consensus private key in the node process.

## 1.1 External anti-rollback witness client (partial implementation)

- Added `node/signer-anti-rollback-witness.js`, a provider-neutral HTTPS client using the repository's TLS 1.3 mutual-authentication and SPKI-pinned transport.
- The client requires a dedicated witness mTLS identity and an explicit witness server SPKI pin; its identity is bound to `(chainId, validatorPublicKey, signerInstanceId)`.
- It implements strict response validation for read, audited create-if-absent enrollment, and one-generation digest compare-and-set advance. Network errors, non-success responses, identity mismatch, malformed state/receipts, and unknown service errors fail closed.
- Added focused tests in `tests/signer-anti-rollback-witness.test.js` and the wire contract in `docs/security/signer-witness-http-api.md`.
- **Not yet integrated:** the signer journal/CLI do not call this client, there is no witness server implementation or operator enrollment workflow, and the startup signing gate/three-way reconciliation remain absent. This is a transport/client foundation only, not active anti-rollback protection.

## 2. Security boundary and assets

### Protected assets
1. Validator Ed25519 private key and signer-side durable anti-equivocation state.
2. Validator identity, chain ID, height/round/operation/target binding.
3. Availability and integrity of the consensus signing path.
4. Audit evidence for provisioning, rotation, revocation, restore, and operator actions.

### Actors
- **Node process:** untrusted to hold private key in remote mode; authenticated client allowed to request only the configured validator identity.
- **Signer process:** sole holder/use authority for the consensus private key and signer journal.
- **Operator:** privileged for provisioning, policy, rotation, revocation, backup, and recovery; requires authenticated dual-control for sensitive changes.
- **Network attacker:** may intercept, replay, delay, reorder, truncate, or flood transport traffic.
- **Compromised node:** may submit malformed or conflicting requests but must not be able to make the signer violate its own anti-equivocation policy.
- **Compromised signer host:** potentially exposes key and journal; must trigger revocation/incident procedure. TLS alone does not mitigate host compromise.

## 3. Target architecture

```
Consensus engine
  |  versioned envelope; finite deadline
  v
RemoteSignerClient (node process)
  |  TLS 1.3 mutual authentication + pinned signer SPKI
  |  bounded request/response; authenticated correlation
  v
RemoteSignerService (separate process/host)
  |  authorize client certificate -> allowed chain + validator key
  |  validate exact envelope and recompute consensus preimage
  |  bounded queue/concurrency; per-tuple serialization
  v
SignerJournal (durable write-ahead intent / signed result)
  |
  v
KeyProvider (separate interface; HSM/OS keystore or explicitly approved secure provider)
```

The remote adapter is opt-in and disabled by default. No automatic fallback to an in-process keyfile is allowed after a remote signer error, timeout, certificate failure, or authorization failure.

## 4. Request and response contract

### Request envelope

Use a strict versioned JSON object with exactly these fields:

- `version`: protocol version, initially `1`.
- `requestId`: SHA-256 of canonical serialization of all semantic envelope fields (excluding requestId itself).
- `chainId`: exact configured chain ID.
- `validator`: signer public key configured at signer provisioning.
- `height`: positive safe integer.
- `round`: non-negative safe integer.
- `operation`: `proposal`, `prevote`, or `precommit`.
- `polkaRound`: required only for proposal, with `-1 <= polkaRound < round`.
- `targetHash`: lowercase 32-byte hex block hash, or the protocol's exact NIL encoding for votes.
- `message`: exact canonical consensus preimage generated by the node.

The signer must reject unknown fields, missing fields, invalid integer ranges, invalid hash/NIL forms, mismatched chain/key identity, and any message that differs from an independently recomputed `proposalMessage` or `voteMessage`.

### Response envelope

Return only:
- `version`
- `requestId`
- `validator`
- `signature`
- `outcome` (`signed` or a typed failure)

The node must require exact requestId and validator matches, then verify the Ed25519 signature locally against the expected message before any proposal/vote is broadcast. A response from a different request, key, or message is rejected.

### Replay and idempotency

The signer serializes requests by tuple:
`(chainId, validator, height, round, operation)`.

- First request: persist the exact intent durably before private-key use.
- Duplicate exact envelope: return the same stored signature after verifying it.
- Same tuple with any changed semantic field or target: reject as equivocation.
- Timeout/lost response: outcome is unknown. Retry only the exact same requestId and envelope.
- If signer state is unavailable, corrupt, inconsistent, or cannot be persisted: fail closed and do not sign.
- Do not silently clear or compact anti-equivocation records.

## 5. Transport requirements

- Use Node built-in HTTPS with TLS 1.3 only.
- Require a client certificate and validate the client's pinned SPKI identity before parsing an HTTP request body.
- The client must pin the signer SPKI identity before sending the request body. Never disable identity verification without an explicit pin check.
- Map each authorized client certificate to an allowlist of permitted `chainId` and validator public keys. A valid TLS certificate alone is not authorization to sign for arbitrary validators.
- Use a dedicated signer transport identity, separate from node-to-node TLS identity and consensus signing key. The current CLI rejects reuse of the same TLS certificate fingerprint for node and signer-client identities.
- Support controlled certificate overlap for rotation: old and new pins may coexist only during a documented, bounded transition window; record activation and retirement.
- Enforce a strict request body byte limit (initial target 16 KiB), response byte limit (initial target 4 KiB), JSON content type, exact route/method, and finite socket/request deadlines.
- Bound active signing requests and queue depth. Reject overload explicitly; never create an unbounded promise/request queue.
- Apply per-client rate limits and connection limits. Avoid request-body logging and never log private keys, passphrases, raw certificates' private material, or transport secrets.
- Bind the response to the requestId and signer key identity. TLS protects transport; the signature still must be verified by the node.

## 6. Timeout, cancellation, and concurrency semantics

- Node deadline must be finite and strictly shorter than the consensus round duration.
- Abort the client request at deadline and suppress publication on timeout.
- A transport abort does not cancel a signer operation that may already have reached durable intent or private-key use.
- The signer must complete or durably record the intent before acknowledging the operation. Repeated exact requests resolve to the same outcome.
- Enforce one in-flight operation per tuple inside the signer with an atomic in-process queue/lock, while the durable journal remains the restart authority.
- For multi-process or multi-host deployments, do not rely on an in-memory mutex or local lock file. Require a single-writer deployment guarantee or a storage/coordination primitive with proven compare-and-set/transaction semantics and crash testing.
- Never run two signer instances against the same journal on a shared filesystem unless that storage's locking and durability guarantees have been independently validated.

## 7. Key lifecycle and operations

These are separate gated capabilities, not implied by implementing the HTTPS endpoint:

1. **Provisioning:** authenticated ceremony; verify public key against approved validator identity; dual-control approval; no key export to node.
2. **Key provider:** define interface; production implementation must use an approved HSM or OS-backed keystore where available. A plaintext or passphrase-decrypted JSON key in a generic service process is a development fixture only, not production readiness.
3. **Rotation:** explicit chain-governed activation height/epoch; dual approval; old/new identity overlap only as approved by the chain transition; preserve old signer journal read-only.
4. **Revocation:** immediately disable signing for the affected key/client certificate; follow the authoritative validator-set/governance procedure; never rewrite historical signatures.
5. **Backup:** encrypted offline backup of key and journal under separate access controls; signer journal backups must be complete and integrity-checked.
6. **Restore drill:** restore to an isolated host, verify journal digest and chain identity, reconcile journal against replay-verified chain, then perform a non-production signing test.
7. **Compromise response:** stop signer and node, isolate host, preserve evidence, revoke credentials/identity through the approved chain process, rotate to a new identity, and document incident review.

## 8. Required tests and evidence

### Unit / protocol tests
- Exact canonical envelope acceptance and every unknown/missing/invalid field rejected.
- Wrong chain ID, validator key, operation, polka round, target hash, NIL encoding, and message rejected.
- Wrong/missing client certificate, wrong server pin, expired/rotated certificate, and unauthorized client-to-validator mapping rejected.
- Response requestId/key mismatch and invalid signature rejected by node.
- Exact duplicate request idempotent across signer restart; changed target in same tuple rejected.
- Disk full, permission denied, partial write, fsync/rename failure, corrupt journal, and journal unavailable all fail closed.
- Late response after node deadline never causes proposal/vote publication.
- Queue full, concurrency cap, per-client rate limit, and shutdown with in-flight requests have deterministic outcomes.
- No secret material appears in logs, errors, metrics, or test snapshots.

### Multi-process / multi-machine fault injection
- Kill signer before intent persistence, after intent persistence, during private-key operation, after signature creation, and after response write.
- Kill/restart node at each corresponding point.
- Drop, delay, duplicate, reorder, and truncate requests/responses.
- Attempt concurrent conflicting requests from two authenticated node clients.
- Rotate server/client certificates while requests are in flight.
- Restore signer journal from backup and reconcile with chain state.
- Test disk exhaustion and filesystem/host restart.
- Demonstrate that no two independent signer instances can sign conflicting targets for one tuple.

### Independent review gates
- Protocol review by an independent reviewer.
- Security review of TLS pinning, client authorization, key custody, journal durability, concurrency, recovery, and operational controls.
- Multi-machine evidence attached to Issue #124.
- Explicit production approval after review; until then remote signer stays disabled by default.

## 9. Proposed bounded implementation sequence

| Stage | Deliverable | Gate |
| --- | --- | --- |
| A | Strict envelope module and canonical request/response schemas | Prototype implemented; protocol tests pass on prior CI head |
| B | Signer service with injected journal backend, software-key mode, and trusted provider-module contract | Implemented as a single-process reference service; provider contract is tested, but no production HSM/PKCS#11/OS-keystore adapter exists |
| C | TLS 1.3 mTLS transport, pins, client authorization, bounded HTTP | Implemented with negative transport tests and security scans |
| D | Node RemoteSignerClient, peer-identity provisioning, and opt-in CLI configuration | Implemented on PR #182 branch; remote mode forbids local fallback and locally verifies signatures |
| E | Multi-process concurrency, restart, and fault injection | No conflicting signatures under tested races |
| F | Key lifecycle, backup/restore, operator runbooks | Drills and dual-control evidence |
| G | Independent protocol/security review | Explicit approval before production enablement |

## 10. Non-goals and invariants

This work must not change consensus thresholds or rules, proposer selection, VRF activation, Genesis, validator membership, StateRoot V2 activation, Testnet/Mainnet configuration, or economic parameters.

It must not:
- merge PR #125 as a side effect;
- enable remote signing by default;
- silently migrate V1 journals;
- reset, prune, or truncate anti-equivocation evidence;
- fall back to local private-key signing after remote signer failure;
- claim HSM, OS-keystore, multi-host safety, or production readiness without implementation and evidence.

## 11. Current conclusion

The PR #182 branch now contains a prototype end-to-end remote signer path: strict envelopes, TLS 1.3 mTLS transport, a single-process durable journal, a standalone signer CLI, peer-identity provisioning, and opt-in node CLI wiring. In remote mode, the node process does not load the validator consensus private key; it uses a separate mTLS client identity, explicit CA trust, and a pinned signer SPKI. Consensus independently verifies each returned Ed25519 signature, and the CLI forbids local-key fallback.

The signer CLI validates Genesis and supports two mutually exclusive modes: an encrypted software keyfile, or a trusted provider module whose configured public key must match Genesis and whose signing ability is checked with a startup challenge. Provider mode avoids loading the validator keyfile and does not require the validator-key passphrase in the CLI environment. The module executes as trusted code inside the signer process and is not sandboxed. The repository still has no production HSM/PKCS#11/OS-keystore adapter, and the journal remains single-process only. Multi-process/multi-host anti-rollback, independent monotonic witness, certificate lifecycle, secure provisioning/rotation/revocation, backup/restore drills, broader fault injection, and independent security review remain required before real validators can use it. Remote mode remains opt-in; no consensus, Genesis, validator-set, Testnet/Mainnet, PQC runtime, or economic rule is changed.

## 9. Startup reconciliation protocol (design specification added)

The normative design is now documented in [remote-signer-startup-reconciliation-protocol.md](./remote-signer-startup-reconciliation-protocol.md). It defines the three-way comparison between the node V2 safety journal, replay-verified chain, and signer journal; authenticated complete-view requirements; fail-closed outcomes; anti-rollback/single-writer requirements; recovery evidence; and focused fault-injection acceptance cases.

This is a **specification only**. The current `POST /v1/sign` endpoint and local signer journal do not implement the reconciliation view, freshness witness, snapshot completeness proof, node startup gate, or durable reconciliation receipt. Do not interpret this documentation commit as implementation completion or production approval.

Implementation remains blocked on explicit decisions for:
1. the external anti-rollback witness and its trust root, including an independently anchored first-enrollment record that distinguishes a new signer from a missing/rolled-back journal; after enrollment, missing journal state must halt rather than initialize empty;

The proposed vendor-neutral interface and ordering contract are documented in [signer-anti-rollback-witness-contract.md](./signer-anti-rollback-witness-contract.md). It specifies authenticated read, create-if-absent enrollment, linearizable generation/digest compare-and-set, crash ordering, and recovery behavior. It does not select or claim an implemented witness backend.
2. signer single-writer/fencing semantics across process and host failures;
3. complete history horizon, retention, and snapshot pagination proof;
4. reconciliation receipt persistence/invalidation;
5. operator recovery authorization and evidence preservation.

The required behavior matrix and focused acceptance list in the protocol document are the implementation contract. Once the above choices are settled, implement the protocol in staged, independently reviewable changes. No Genesis, consensus, or economic parameters are changed by this work.

## Additional blocker: validator-scoped single-writer fencing

The current witness service is keyed by the full signer identity including `signerInstanceId`. Different instances for the same validator can therefore maintain independent witness generations. This does not provide validator-wide single-writer exclusion.

A design-only proposal now exists at [validator-scoped-signer-fencing-design.md](./validator-scoped-signer-fencing-design.md). It requires one validator-scoped authoritative record, monotonic ownership epochs, dual-controlled handoff, and enforcement at the actual signing-key custody boundary. The design is not implemented. Do not deploy multiple signer instances for one validator or describe the current witness prototype as providing cross-instance fencing.


## 10. Ambiguous external-provider outcome and restart recovery

The signer journal persists an `intent` before invoking `signMessage(preimage)`. If the provider completes an Ed25519 operation but its response is lost, or the signer process stops before the `signed` record is durably renamed and directory-synced, restart finds the durable intent and invokes the provider again for the exact same consensus preimage.

This is safe only under the following provider contract:

- The provider implements the repository's Ed25519 signing semantics. Ed25519 signatures are deterministic for a fixed private key and exact message; a retry for the same configured key and byte-identical preimage must therefore produce the same signature.
- The provider must not reinterpret, normalize, prepend, or otherwise transform the preimage.
- A retry of an existing intent must not silently select a different key version. Key rotation requires a separately authorized migration/reconciliation procedure; an old intent cannot be completed with an unrelated key.
- Providers must tolerate repeated calls for the same preimage. Hardware audit counters or billing side effects may record multiple attempts, but must not change the signature semantics.
- If the provider cannot guarantee the same Ed25519 key and deterministic result across restart, the journal must remain fail-closed for that intent until an operator reconciles it. It must not discard the intent or sign a conflicting tuple.

A regression test now simulates a provider that computes a valid signature and then loses its response. The first process retains the durable intent; after restart the same preimage is submitted again, the returned signature is verified and persisted, exact subsequent retries return the persisted signature, and a conflicting target for the same height/round/operation is rejected.

**Boundary:** this test validates local journal recovery semantics with a deterministic test provider. It does not prove HSM behavior, cross-host idempotency, atomicity with a distributed Witness, or fencing of a retired signer instance. The production provider must be independently qualified against this contract.
