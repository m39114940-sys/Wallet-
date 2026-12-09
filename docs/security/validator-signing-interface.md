# Validator signing interface (initial boundary)

## Purpose

Consensus signing must not require the networking/node process to possess an exportable
validator private key. This change introduces a narrow asynchronous signer contract while
preserving the existing encrypted-keyfile path.

## Contract

A validator signer supplied to `Consensus` has:

- `publicKey`: the 32-byte Ed25519 public key encoded as 64 hexadecimal characters.
- `sign(message)`: an asynchronous function that returns the Ed25519 signature as 128
  hexadecimal characters.

The callback receives the exact existing consensus preimage string. The consensus layer
checks the returned signature against `publicKey` before publishing it. An unavailable,
malformed, or wrong-identity signer fails closed; no proposal or vote is broadcast with an
unverified signature.

For compatibility, the existing `{ publicKey, privateKeyDer }` shape remains accepted and
is adapted internally. Existing encrypted keyfiles and CLI behavior are unchanged.

## Security boundaries and limitations

- This is an interface boundary, not an HSM, OS-keystore, or remote-signer implementation.
- The callback runs in-process today. A future adapter may call a separately protected signer,
  but must authenticate that channel, bind requests to chain/height/round/type/target, apply
  timeouts, and fail closed.
- The local adapter still exposes decrypted private-key material to the node process.
- TLS private keys remain separate from consensus signing keys.
- Existing durable anti-equivocation journal behavior remains mandatory and unchanged.
- Key rotation, revocation, recovery, backup, operator authentication, signer availability
  policy, and independent security review remain open production requirements.

## Non-goals

No consensus rules, Genesis fields, validator membership, chain IDs, network configuration,
StateRoot activation, or Testnet/Mainnet settings are changed.

## Verification scope

Unit tests cover external signing without a private-key field on the signer object, legacy
compatibility, signer unavailability, malformed output, wrong-key output, and message binding.
These tests do not establish production HSM/remote-signer readiness.

## Production signer protocol requirements (design only)

A future out-of-process signer adapter must use a versioned request envelope. The envelope
must bind all of the following fields to the exact consensus preimage:

- protocol version and operation type (proposal, prevote, or precommit);
- chain ID and validator public key;
- height and round;
- proposal polka round where applicable;
- target block hash (or the protocol's explicit NIL value);
- exact canonical message bytes and a request identifier derived from the complete envelope.

The signer must independently validate the envelope, recompute the expected consensus message
from its structured fields, and reject any mismatch. It must never accept a caller-supplied
public key as proof of identity: the signer identity is provisioned and pinned by the operator.
A response must echo the request identifier and signer key identity; the node still verifies
the returned Ed25519 signature locally before gossip.

### Transport and request lifecycle

- Use mutually authenticated TLS 1.3 with pinned signer identity/certificate rotation; do not
  accept unauthenticated network signing endpoints or disable certificate verification.
- Authenticate the node as an authorized client, restrict the signer endpoint to the required
  validator key, and keep transport credentials separate from consensus keys.
- Apply a configurable, finite signing deadline shorter than the configured consensus-round
  duration. The current Consensus default is half of roundMs; external-signer configurations
  that set a deadline equal to or longer than roundMs are rejected. A timeout must suppress
  publication even if a late response subsequently arrives.
- Treat a timeout or lost response as an unknown outcome, not proof that the signer did not
  sign. Retries must use the identical request identifier and exact envelope. The signer must
  make duplicate requests idempotent and must refuse a different target for an already-used
  (chainId, validator, height, round, operation) tuple.
- Never retry by changing height, round, operation, or target under the same request identifier.
  If the outcome remains unknown, halt signing for that tuple until the durable anti-equivocation
  journal and signer state have been reconciled.
- Bound concurrency and queue depth. Reject overload rather than allowing unbounded signing
  work to accumulate. Record latency and outcome metadata without logging private material or
  raw credentials.

### Key lifecycle and operator controls

- Provision keys through an auditable ceremony; record the validator public key and approved
  identity before enabling signing.
- Rotation must use an explicit activation height/epoch, dual-control approval, and a verified
  transition between old and new identities. Never silently replace a key at a running height.
- Revocation must immediately disable signing for the affected identity and trigger a documented
  validator-set/governance procedure; it must not rewrite historical signatures.
- Recovery and backup must use encrypted, access-controlled, offline-capable procedures with
  tested restore drills. Backups must not be available to the node process or ordinary operators.
- Require strong operator authentication and role separation for provisioning, rotation,
  revocation, restore, and policy changes. Log who/what/when and the approved change reference.
- Define signer outage, disaster recovery, compromise response, and safe validator shutdown
  procedures before production use.

### Failure and recovery semantics

The node must fail closed: no proposal or vote is broadcast without a locally verified signature.
A durable vote intent is written before requesting a vote signature. If signing fails after that
write, a retry may only request the exact previously persisted target. It must never sign a new
target for that same height, round, and vote type.

Proposal signing has the same unknown-outcome problem when a request times out or its response is
lost. The node therefore keeps the proposal-round marker after any signing error and does not
automatically retry a newly assembled proposal in that round. Progress may resume in a later
round, while a production remote signer must additionally enforce durable signer-side
anti-equivocation across process restarts. This deliberately favors safety over same-round
liveness until that signer-side protocol exists.

This section is a production design contract, not evidence that a remote signer, HSM, key
rotation, or recovery workflow has been implemented. Those capabilities require separate
implementation, multi-machine tests, threat modeling, and independent security review.


## Durable proposal intent journal

Validator safety journal schema version 2 stores a write-ahead proposal intent for each
(height, round). The record binds the validator and chain identity in the journal header,
the height in the journal state, and the exact canonical proposal preimage, complete block payload, block hash,
and polka round/proof in the intent. The intent is fsynced before the signer is invoked.

After a timeout, lost response, or process restart, the node may request a signature only
for the identical preimage already recorded for that round. A different block hash or
polka round is rejected before invoking the signer. Proposal intents remain until the
height advances. The current implementation compacts proposal intents to the highest durable round and retains lock evidence separately. This bounds record count, not serialized bytes: block payloads and polka proofs can still make the journal large. There is no protocol-derived byte ceiling or checkpoint/retention scheme yet, so treat storage exhaustion and unbounded load size as unresolved production blockers.

**Migration gate:** version 1 safety journals do not contain proposal intents and cannot
prove that an earlier process did not sign a proposal. They are rejected with
`CONSENSUS_SAFETY_MIGRATION_REQUIRED`. Do not delete, reset, hand-edit, or automatically
upgrade the journal to bypass this gate. Keep the original V1 journal preserved read-only
for forensic review and keep that validator process stopped.

There is currently no approved in-repository procedure that proves a V1 validator's
proposal-signing history complete, and no implemented governance/key-rotation workflow
that can safely establish a replacement signing identity. Therefore **a V1 validator
must not be resumed with the same key by simply creating a fresh V2 journal**, even if
its local chain appears synchronized. Chain state alone cannot prove that no conflicting
proposal signature was previously produced or lost. Resumption requires a separately
approved, chain-governed validator identity transition to a new signing key, plus an
operator runbook that preserves and audits the old journal and signing records. Until
those prerequisites exist and are independently reviewed, the safe action is to keep
the affected validator offline. This is an intentional fail-closed compatibility break,
not an automatic migration.

This local journal is only one layer. It does not replace durable signer-side idempotency
and anti-equivocation in a future remote signer, nor multi-machine crash/restart testing
or independent security review.

## Startup reconciliation contract (design only; not implemented)

A production remote signer must expose an authenticated, read-only reconciliation
operation before the node is allowed to issue any new signature after startup. The
operation must identify the exact validator key and chain domain and return durable
signing records with a consistency guarantee strong enough to distinguish a committed
record from a temporarily unavailable or stale view. An unavailable, unauthenticated,
stale, or ambiguous response is a startup failure for that validator; it is never
interpreted as an empty signer history. Likewise, a missing signer journal must never be
treated as a fresh empty journal after enrollment. First enrollment requires an explicit
auditable record anchored outside the journal rollback domain; after that record exists,
loss of either the journal or its required enrollment evidence halts signing.

Reconciliation is a three-way comparison of (1) the node's V2 safety journal,
(2) the replay-verified local chain and its committed tip, and (3) the signer's durable
anti-equivocation records. The node must not mutate or discard any of these sources
merely to make them agree.

Required outcomes:

| Observed condition | Required action |
| --- | --- |
| The journal and signer contain the same request identity and exact canonical preimage; the chain does not contradict the recorded height/target | Permit recovery of that exact intent only. |
| The journal contains an intent but the signer reports no record | Do not infer that signing never began. Permit no new target for the tuple; require an authoritative signer proof that the lookup is complete and that the signer atomically records intent before signing. Otherwise halt for operator review. |
| The signer contains a signing record absent from the node journal | Halt signing for the validator, preserve both records, and raise a security incident. Do not reconstruct or delete the missing node record automatically. |
| The journal and signer bind the same tuple to different request identities, messages, or targets | Halt signing immediately; preserve evidence and require independent investigation. |
| The committed chain conflicts with a journal lock, committed checkpoint, or signer record | Halt signing and synchronization-based repair. Treat this as possible rollback, conflicting history, or compromised state. |
| Any source is unavailable, corrupt, identity-mismatched, or cannot provide a complete view | Fail closed; do not treat missing evidence as proof of absence. |

For each record, comparison must cover chain ID, validator public key, height, round,
operation, proposal polka round when applicable, target hash/NIL value, canonical
message bytes, and request ID. The signer must recompute the message from structured
fields; comparing only a caller-supplied hash or request ID is insufficient.

A committed block may help establish the chain's accepted history, but it does not
erase an unmatched signer record or prove that no other signature was emitted. Likewise,
a matching local journal does not establish that a remote signer has durable state.
No automatic conflict resolution, journal reset, signer-state deletion, or key reuse is
permitted by this contract.

Implementation must add deterministic tests for every row above, including stale and
unavailable signer queries, crash between durable signer intent and signature response,
lost response after signing, signer record absent from node journal, and chain rollback.
It must then be exercised across separate node and signer processes/machines with
fault injection and independently reviewed before production enablement.

This contract is a design requirement only. The current code does not implement remote
signer reconciliation or signer-side durable idempotency, and this document does not
authorize V1 journal migration, validator-key rotation, or production activation.

## Local durable signer journal prototype (not production remote signer)

The branch now includes `node/validator-signer-journal.js`, a single-process local
reference implementation for signer-side anti-equivocation. It accepts a strict,
versioned envelope for proposal, prevote, or precommit; recomputes the canonical
consensus message; derives a request ID from the complete envelope; and keys durable
records by chain, validator, height, round, and operation. It writes and fsyncs the
intent before using the private key, then stores the verified signature. An identical
retry returns the stored signature; a different target or preimage for the same tuple
is rejected. The private key is not written to the journal.

The journal uses atomic replacement and directory fsync, and a process lock prevents
two local signer instances from opening the same journal concurrently. A lock left by
a process crash is deliberately not auto-cleared: preserve the lock and journal, verify
the old signer process is stopped, investigate the last durable intent, and follow an
operator-approved recovery procedure before reopening. Do not blindly delete the lock.

The prototype is not automatically constructed or lifecycle-managed by `ChainNode`.
However, `ValidatorSignerJournal` implements the same asynchronous `sign(message)`
contract and can be supplied explicitly as the validator signer object by the caller.
It is not an out-of-process signer, HSM, mTLS transport, or production deployment path.
Its process lock is local-filesystem coordination only; it does not establish multi-host
consensus or protect a journal on an unsafe shared filesystem. Production use still
requires the full remote protocol, signer-side durable reconciliation, key lifecycle
controls, multi-machine fault injection, and independent review listed above.


## Local signer journal adapter

The local `ValidatorSignerJournal` accepts the exact canonical `SNN-VOTE-v1` and
`SNN-PROPOSAL-v1` strings supplied by `signValidatorMessage`, and validates the
decoded chain, operation, height, round, and target before recording or signing. It
therefore implements the existing async `sign(message)` validator interface and may
be supplied as the `validator` object to `ChainNode`. The caller remains responsible
for constructing it with the correct chain/key identity and closing it during orderly
shutdown. This is an in-process local journal adapter, not a remote signer, HSM, or
production key-custody system; its storage growth and crash recovery still require a
protocol-reviewed checkpoint/retention design.

The adapter honors an already-aborted `AbortSignal` and rechecks cancellation when a
request reaches the head of its serialized signing queue, so a timed-out request that
was still queued cannot create a new intent or reach private-key signing. Once a request
has begun its durable intent/signing sequence, cancellation cannot roll back that intent
or guarantee that cryptographic signing stops; the durable record remains authoritative
and any late completion must be treated as an ambiguous outcome, never as permission to
sign a different preimage for the same consensus tuple.


## Local filesystem trust boundary

The local journal's lock-file inode checks are defense in depth, not a complete
defense against an attacker who can modify the journal directory concurrently.
The implementation checks the lock path with `lstat` and then unlinks it; Node's
current path-based filesystem calls do not make that check-and-unlink sequence
atomic against a hostile directory writer. The deployment must therefore place
`dataDir` in a directory owned by the signer operator and not writable by any
untrusted user or process. Do not use a shared, group-writable, world-writable,
attacker-controlled, or otherwise untrusted directory.

The constructor requests mode `0700` when it creates a new directory, then checks
the resolved final directory and its ancestor path before creating the lock. On
POSIX systems it rejects symlink traversal, non-directory ancestors, and writable
ancestor directories unless the sticky bit is set (to permit protected shared
locations such as `/tmp`). It also rejects a final directory not owned by the
current OS user where `process.getuid()` is available, or any group/other
permission bits on that final directory. It does not silently chmod or repair an
existing directory: operators must provision it with private permissions before
startup.

These path checks narrow the local trust boundary; they are not an
`openat`-style race-free filesystem transaction and do not protect against a
privileged or concurrently authorized attacker who can replace path components
between checks and later filesystem operations. Use a dedicated directory
controlled by the signer OS account, keep its parent path non-writable by
untrusted users, and apply filesystem/backup review. If that trust boundary
cannot be established, do not run this signer there.

## Detailed startup reconciliation specification

The implementation-level contract, outcome matrix, anti-rollback requirements, recovery rules, and focused acceptance plan are maintained in [remote-signer-startup-reconciliation-protocol.md](./remote-signer-startup-reconciliation-protocol.md). This is design documentation only; the authenticated reconciliation endpoint and startup signing gate remain unimplemented.
