# Witness ABCI command protocol v1

**Status:** experimental command/state reference for an isolated, disposable CometBFT prototype. CHALLENGE and RECONCILE v3 support is implemented on the work branch; not production-approved.
**Scope:** deterministic commands and state transitions for the external signer-witness control plane.
**Non-goals:** SmartNode block consensus, validator selection/stake, user balances, token economics, EVM, VRF, PQC activation, Genesis, and Mainnet/Testnet activation.

## 1. Authority boundaries

The witness application orders only signer-safety records. It MUST NOT validate or finalize SmartNode blocks, choose SmartNode validators, hold SmartNode validator private keys, or authorize a SmartNode block that fails normal chain validation.

The ABCI application is deterministic state-machine logic. CometBFT supplies replicated ordering and commit proofs. The signer MUST independently verify a commit proof against a separately pinned, versioned witness validator set. An RPC success response, TLS session, transaction hash, or local receipt hash is not proof of quorum commitment.

The disposable prototype dependency baseline is selected separately in `witness-cometbft-prototype-decision.md`: CometBFT v0.40.1 and Go 1.25.0. This protocol does not freeze an operator credential format, a signer-consumed commit-proof envelope, or a durable storage implementation; those remain gated on exact-version integration and independent review.

## 2. Canonical encoding

Commands use a versioned binary envelope. JSON may be used only as operator-facing input and MUST be strictly parsed and converted to canonical bytes before submission. Consensus logic MUST NOT hash raw JSON, map iteration order, locale-dependent text, floating-point values, or wall-clock timestamps.

Version 1 rules:
1. Fixed-width unsigned integers are big-endian: u8, u16, u32, u64.
2. Byte strings are u32(length) followed by bytes; maximum command size is 16 KiB.
3. Text is valid UTF-8, NFC-normalized, and length-prefixed. Protocol identifiers are restricted to ASCII.
4. Hashes and public keys are fixed-width 32-byte values, not hexadecimal text.
5. Optional values use a one-byte tag: 0 absent, 1 present, followed by the value when present. Other tags are invalid.
6. Lists carry a u16 count, are sorted by canonical byte representation, and contain no duplicates.
7. Unknown versions/tags, trailing bytes, non-canonical encodings, integer overflow, invalid UTF-8, and oversized fields are rejected.
8. Hashes use SHA-256 with explicit domain-separation strings.

Envelope: ASCII SNN-WITNESS, u16 protocol version 1, u8 command tag, length-prefixed chain ID, length-prefixed command body.

Chain ID is 1–128 ASCII bytes matching [A-Za-z0-9._:-]+. The transaction hash identifies the exact canonical envelope. The application also derives a semantic operation ID and permanently binds it to the first accepted command bytes.

Cross-language test vectors are required before interoperability is claimed.

### 2.1 Exact v1 command-body layout

All command bodies are encoded in the following order. The common prefix is:
1. validatorPublicKey: 32 raw bytes;
2. signerInstanceId: u32 byte length followed by 1–128 ASCII identifier bytes;
3. operationId: 32 raw bytes;
4. expectedStateVersion: u64 big-endian. This equals the record's current auditSequence; it is zero for an absent record and must match exactly.

Every variable byte field uses u32 length followed by bytes. Authorization proof is opaque at this layer, must be 1–4096 bytes, and is never accepted as valid merely because it parsed. Every command body is at most 16 KiB. All command bodies must be fully consumed; trailing bytes are invalid.

Command-specific suffixes:
- ENROLL: initialJournalDigest (32 bytes), authorizationProof (length-prefixed).
- ADVANCE: expectedOwnerEpoch (u64), expectedJournalGeneration (u64), expectedJournalDigest (32), nextJournalDigest (32), authorizationProof.
- TRANSFER: expectedOwnerEpoch (u64), expectedJournalGeneration (u64), expectedJournalDigest (32), proposedOwnerSignerInstanceId (length-prefixed ASCII identifier), authorizationProof.
- REVOKE: expectedOwnerEpoch (u64), expectedJournalGeneration (u64), expectedJournalDigest (32), reasonCode (u16), authorizationProof.
- RECOVER: expectedStateCommitment (u8 optional marker 0 = absent, 1 = followed by 32 bytes), proposedOwnerSignerInstanceId (length-prefixed ASCII identifier), proposedOwnershipEpoch (u64), recoveredJournalGeneration (u64), recoveredJournalDigest (32), recoveryEvidenceCommitment (32), authorizationProof.\n- CHALLENGE (tag 6): expectedOwnerEpoch (u64), expectedJournalGeneration (u64), expectedJournalDigest (32), non-zero startupChallenge (32), authorizationProof.\n- RECONCILE (tag 7): expectedOwnerEpoch (u64), expectedJournalGeneration (u64), expectedJournalDigest (32), non-zero startupChallenge (32), reconciliationDigest (32), authorizationProof.

All identifiers match [A-Za-z0-9._:-]{1,128}. All u64 values are unsigned and must not overflow. The JavaScript codec in `node/witness-command-body.js` is the reference parser/encoder for these byte layouts; its tests are in `tests/witness-command-body.test.js`. It intentionally does not verify authorization proofs or execute state transitions. A Go implementation must match the fixed vectors and malformed-input rejection before interoperability is claimed. The Go reference codec lives in `witness/command_body.go` and `witness/command_envelope.go`; run `cd witness && go test ./...`. The pinned Go CI workflow is `.github/workflows/witness-codec.yml`.

The V1 canonical empty-journal bytes and digest are now defined from the current signer journal's actual initial state. A future journal schema must introduce a versioned replacement encoding.

The deterministic in-memory reference transition engine is `witness/state_machine.go`, with focused tests in `witness/state_machine_test.go`. It requires an injected deterministic authorization verifier; the repository does not yet ship a production authority-key/signature policy. The engine is in-memory only and is not yet wired into ABCI or durable storage. RECOVER always fails closed.

The CometBFT v0.40.1 interface conformance scaffold is `witness/abci_disabled.go`. It accepts only empty proposals, rejects every transaction, and aborts snapshot installation. It exists solely to prove the pinned ABCI interface compiles and to keep the prototype fail-closed; it is not an operational Witness application. CI run `48674066222` completed successfully with `go test ./...` and `go vet ./...` on the codec/disabled-app source tree.


## 3. Common identity and replay fields

Every state-changing command includes:
- validatorPublicKey: exactly 32 bytes;
- signerInstanceId: 1–128 ASCII bytes matching [A-Za-z0-9._:-]+;
- operationId: exactly 32 random bytes, generated once and durably persisted by the caller before submission;
- expectedStateVersion: u64;
- authorizationProof: bounded opaque bytes interpreted by the command-specific deterministic verifier.

The authoritative record key is SHA256(domain-separator || length-prefixed chainId || validatorPublicKey). Signer instance is record data, not part of the key, guaranteeing one record per (chainId, validatorPublicKey).

The semantic command digest is SHA256(domain-separator || canonicalEnvelope). Operation IDs are unique within one validator record key (chainId, validatorPublicKey), not globally across unrelated validators. Repeating an operation ID with identical bytes returns its original committed result, even after later record transitions. Reusing it with different bytes is an equivocation error; a valid authorization proof is required before the conflicting bytes are retained as evidence. Operation-ID retention must be covered by durable history/checkpoint semantics; pruning without a verifiable checkpoint is forbidden.

## 4. State record

Each validator record contains schemaVersion, chainId, validatorPublicKey, status (ACTIVE or REVOKED), ownerSignerInstanceId, ownershipEpoch (u64, starts at 1 and never decreases or wraps), journalGeneration (u64), journalDigest (32 bytes), auditSequence (u64), lastTransitionDigest (32 bytes), and lastOperationId (32 bytes). Schema v2 appends startupChallenge (32) and startupChallengeSequence (u64). Schema v3 appends reconciliationDigest (32) after those v2 fields. v1/v2 canonical bytes remain unchanged and readable.

### 4.1 Deterministic commitments and application root

The reference state-machine encoding uses these exact domain-separated SHA-256 constructions:

- record key: `SHA256("SNN-WITNESS-RECORD-KEY-v1" || u32(chainId length) || chainId ASCII || validatorPublicKey32)`;
- command digest: `SHA256("SNN-WITNESS-COMMAND-v1" || canonicalEnvelopeBytes)`;
- transition digest: `SHA256("SNN-WITNESS-TRANSITION-v1" || previousTransitionDigest32 || commandDigest32 || auditSequenceU64BE || operationId32)`. ENROLL uses 32 zero bytes as the previous transition digest;
- record commitment: `SHA256("SNN-WITNESS-RECORD-v1" || canonicalRecordBytes)`.

Canonical record bytes are: schemaVersion u16; length-prefixed chain ID; validator public key (32); status u8 (1 ACTIVE, 2 REVOKED); length-prefixed owner signer instance ID; ownership epoch u64; journal generation u64; journal digest (32); audit sequence u64; last transition digest (32); last operation ID (32). Schema v2 appends startupChallenge (32) and startupChallengeSequence u64; schema v3 appends reconciliationDigest (32). All integers are big-endian. Schema v1/v2 encodings are never reinterpreted.

The application root includes three separately sorted Merkle trees: records, accepted operations, and authorized operation-ID conflict evidence. Record leaves hash the record key and record commitment. Operation leaves hash record key, operation ID, command digest, transition digest, audit sequence, and resulting record commitment. Conflict leaves hash record key, operation ID, first command digest, and conflicting command digest. Each tree sorts leaves by its canonical key; internal nodes are `SHA256("SNN-WITNESS-MERKLE-NODE-v1" || left32 || right32)`; an unpaired final node is promoted unchanged. An empty tree root is `SHA256("SNN-WITNESS-MERKLE-EMPTY-v1" || treeNameASCII)`. The final app hash is `SHA256("SNN-WITNESS-APP-v1" || u32(chainId length) || chainId ASCII || recordsRoot32 || operationsRoot32 || conflictsRoot32)`.

Accepted operation IDs retain exact canonical command bytes and their original receipt. Exact retries return that receipt without changing the state. A different, independently authorized command reusing the same operation ID is rejected and retained as conflict evidence; repeating the same conflict does not duplicate evidence. Operation and conflict history must not be pruned without a separately verified checkpoint protocol.


An absent record means UNENROLLED; it is not equivalent to a missing database response. Backend errors, corrupt state, unsupported schema, or unavailable state fail closed.

The application state root must be computed from records sorted by canonical record-key bytes, using a versioned domain-separated leaf/root construction. The exact Merkle construction and proof format must be frozen with the implementation and published with independent test vectors before signer reliance.

## 5. Commands and deterministic transitions

### ENROLL (tag 1)

Fields: common identity, initial journal digest, and enrollment authorization proof.

Preconditions: no record exists; expected state version is zero; authorization validates under the configured enrollment policy; initial digest is SHA-256 of the exact canonical empty-journal bytes. For current signer-journal V1, those bytes are UTF-8 compact JSON with exact property order `version`, `chainId`, `publicKey`, `records`: `JSON.stringify({version:1, chainId, publicKey:validatorPublicKey, records:{}})`. The reference helper is `node/witness-empty-journal.js`; its fixed digest vector is tested in `tests/witness-empty-journal.test.js`. Any future journal schema changes require a new versioned empty-state encoding, not reinterpretation of V1.

Transition: create ACTIVE record; set owner; set ownership epoch 1; set journal generation 0 and initial digest; set audit sequence 1; bind operation ID and transition digest. Exact duplicate returns original result. Conflicting enrollment is rejected. Owner selection by startup order or unauthenticated first request is forbidden.

### ADVANCE (tag 2)

Fields: common identity, expected owner epoch, expected journal generation/digest, and next journal digest.

Preconditions: record is ACTIVE; signer instance equals current owner; state version, epoch, generation and digest match exactly; next generation equals current plus one; next digest differs; authorization validates for the journal-advance policy.

Transition: increment journal generation and audit sequence exactly once; replace digest; bind operation ID and transition digest. ADVANCE cannot change owner, epoch, chain, validator key, or status. It is not by itself a signature authorization.

### TRANSFER (tag 3)

Fields: current-owner identity, expected owner epoch, expected generation/digest, proposed new signer instance, and independent handoff authorization proof.

Preconditions: record is ACTIVE; owner, epoch, generation and digest match exactly; proposed owner differs; new epoch is exactly current epoch plus one; authorization binds chain, validator, old/new owner, current epoch, digest and approval policy.

Transition: replace owner, increment epoch once, preserve journal generation/digest, increment audit sequence, and bind operation ID/digest. Timeout, heartbeat expiry, process disappearance, RPC failure, or wall-clock lease cannot authorize transfer. Witness metadata does not revoke an exportable private key; automatic multi-host takeover remains disabled until the key boundary enforces fencing.

### REVOKE (tag 4)

Fields: common identity, expected owner epoch, expected generation/digest, reason code, and dual-control authorization proof. Preconditions require exact current owner/epoch/generation/digest and valid proof. Transition sets REVOKED, increments audit sequence, and binds operation ID/digest. REVOKED records cannot use ordinary ADVANCE or TRANSFER.

### RECOVER (tag 5)

Fields: validator identity, expected current state commitment or explicit expected-absent marker, proposed owner/epoch, recovered journal generation/digest, recovery evidence commitment, and dual-control recovery proof.

RECOVER is incident-only, never a reset shortcut. Its authorization policy must be independently specified. Proposed epoch must exceed the last known epoch. Missing/rolled-back replica recovery requires authenticated committed history or an external checkpoint; one operator's database snapshot is insufficient. Until authority and checkpoint rules are reviewed, implementations MUST reject RECOVER.

## 6. Authorization verification

Authorization proofs are structured command data, not free-form approval strings. Every replica deterministically verifies the exact canonical command fields.

The prototype must define the authority public-key set/version, threshold and distinct-signer rule, signature algorithm/encoding, domain-separated signed preimage, rotation/revocation, and recovery ceremony. No operator private key, token, certificate key, or recovery secret may be committed to the repository or embedded in production fixtures.

Until that policy is specified, ENROLL, TRANSFER, REVOKE, and RECOVER are unavailable on any network intended to protect real keys.

## 7. Deterministic execution and errors

The same committed command and prior state must produce identical state transitions on every replica. Application execution MUST NOT depend on wall-clock time, local filesystem, network lookups, random values, environment variables, process identity, or RPC responses.

Pre-checks may reject malformed transactions before consensus, but authoritative validation and mutation occur in the deterministic block-finalization path. Mempool acceptance is not committed state.

Invalid commands cause deterministic rejection and no mutation. Required error classes: unsupported version, non-canonical command, command too large, invalid identity, unenrolled, already enrolled, owner mismatch, epoch conflict, generation conflict, operation-ID reuse, invalid authorization, revoked, and recovery-not-configured.

Exact retry returns the same committed result without incrementing counters. Conflicting retry is rejected and retained as evidence without mutating the authoritative record.

## 8. Commit result and signer verification

A successful transition is associated with canonical command bytes/hash, witness chain ID, committed block height, post-block application hash, deterministic transition result and record commitment, commit proof, and exact validator-set version.

The signer independently verifies commit proof, validator-set trust chain, chain ID, height/freshness policy, application hash, transaction inclusion, and resulting record commitment. It rejects untrusted/stale validator sets, another chain, conflicting height, or incomplete proof material.

A deterministic receipt hash is an integrity identifier only. It is not a signature, quorum certificate, or freshness proof.

## 9. Bootstrap and membership

The disposable prototype starts with four independently administered witness operators of equal voting power. SmartNode stake/weights are not inputs. Membership changes are a separate governance protocol; ordinary signer commands cannot add, remove, or rotate witness consensus validators. Until a safe authenticated old-set/new-set transition is implemented and tested, membership is immutable after prototype genesis.

## 10. Focused prototype tests

1. Canonical vectors; malformed lengths, trailing bytes, unknown tags and versions.
2. Identical commands yield identical state roots/results across replicas.
3. Competing ENROLL commands for one validator yield exactly one owner.
4. Exact operation retry returns original result without sequence increment.
5. Operation-ID reuse with changed bytes is rejected.
6. ADVANCE rejects stale epoch, generation, digest, owner and skipped generation.
7. Competing ADVANCE commands have one winner.
8. TRANSFER increments epoch once and rejects former-owner commands.
9. REVOKE blocks ordinary transitions.
10. RECOVER is rejected until authority/checkpoint policy is configured.
11. Invalid/insufficient proofs are rejected identically by all replicas.
12. One-node outage progresses only with a valid CometBFT commit; two unavailable nodes do not trigger reduced quorum or local fallback.
13. Partition, delayed messages, conflicting proposals, crash/restart and stale snapshot restore preserve committed history.
14. Signer verification rejects missing, stale, wrong-chain, wrong-set, invalid-signature and wrong-application-hash proofs.

**Current coverage boundary:** the Go unit suite covers canonical body/envelope vectors, empty-journal digest parity, ENROLL/ADVANCE/TRANSFER/REVOKE transitions, exact retry, operation-ID equivocation evidence, stale-version rejection, former-owner fencing, revoked-state rejection, RECOVER fail-closed behavior, invalid proof rejection through a test verifier, and deterministic in-memory app hashes. The local CometBFT integration test now runs four CometBFT nodes in one process with separate application WALs, verifies matching state roots, confirms progress with three of four validators, and confirms no height advancement with two of four. It also verifies a canonical CometBFT commit against an explicitly pinned static test validator set, round-trips a bounded canonical JSON v1 proof envelope, and rejects two-signature, wrong-chain, wrong-set, modified-app-hash, duplicate-key, trailing-JSON, and validator-set-transition proofs. It still does not run four separate CometBFT processes/hosts, have the Node signer consume and independently verify the proof envelope, implement a validator-set trust chain/freshness policy, prove transaction inclusion/record Merkle commitments, exercise partitions/restarts/snapshots, or validate a production authority policy. Those remain integration gates, not completed tests.

Run focused tests after each state-machine change and full repository CI once after the integrated prototype. Local single-process tests do not prove distributed safety or durability.

## 11. Explicit unresolved gates

Do not guess: a durable serializable backend for the signer-witness service (its current in-memory backend remains test-only); Node signer consumption and independent signer-side verification of the v1 commit-proof envelope; validator-set trust chain and freshness policy; transaction-inclusion and record-Merkle proof construction; snapshot/WAL restore and external anti-rollback checkpoint testing; authority keys, threshold and operator ceremony; membership/recovery policy; key-custody enforcement and fencing; separate-process/multi-host deployment; operators, hosting, retention and measured cost.

The 3-of-4 fault target is not itself proof of a correct deployment. All gates require prototype evidence and independent review.

## 12. Safety invariants

- Witness consensus remains separate from SmartNode consensus.
- Witness nodes never hold SmartNode validator signing keys.
- One record exists per (chainId, validatorPublicKey).
- Ownership epoch and journal generation never decrease or wrap.
- No signing is authorized by an unsigned receipt or RPC success.
- No fallback signing occurs during quorum loss or ambiguous recovery.
- No stale snapshot or unverified state transfer can authorize signing.
- No production/Mainnet readiness claim precedes independent review and operational proof.

## Prototype dependency decision

The first disposable four-node prototype is pinned by `docs/security/witness-cometbft-prototype-decision.md` to CometBFT v0.40.1 and Go 1.25.0. This is a prototype-only baseline, not production approval. The disabled interface-conformance scaffold in `witness/abci_disabled.go` is compiled against that release in CI. This proves API compatibility for the scaffold only; it does not mean the deterministic state machine is wired into ABCI or that the application can accept witness commands.
