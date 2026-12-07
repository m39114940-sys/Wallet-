# Proposal-intent journal storage and migration contract

**Status:** design-only; no runtime or on-disk format changes  
**Reviewed baseline:** `main` at `01ef71a36001275e879b660eb71e324ea99424f0`  
**Related:** durable proposal-intent contract, reference model, existing `ConsensusSafetyStore` and `StorageLock`

## 1. Purpose and security boundary

Define the storage and upgrade requirements before adding proposal intents to the validator's existing local anti-equivocation journal.

Protected property:

> Once a validator may have invoked a private-key operation for a proposal slot, recovery must never permit a different proposal payload to be signed for that same slot.

This is a local crash-consistency contract. It does **not** protect against an administrator or attacker restoring both the chain database and the local journal to mutually consistent old copies. Coordinated rollback requires a separately designed and activated external freshness witness.

No database technology, file format, quorum size, witness topology, or production migration procedure is selected by this document.

## 2. Existing baseline facts

The reviewed `main` implementation currently has these relevant properties:

- `ConsensusSafetyStore` persists vote intents, a lock/polka, and committed chain height/hash in `consensus-safety.json`.
- Its write path creates a unique temporary file, writes all bytes, fsyncs the file, renames it over the canonical journal, and fsyncs the containing directory on non-Windows platforms.
- It validates that the journal is a regular file, rejects symlinks during its read path, validates chain and validator identity, and stops on detected rollback or lock conflicts.
- `StorageLock` uses exclusive directory creation to prevent two local node processes from concurrently using the same data directory.
- The consensus proposal path currently tracks `this.proposed` in memory. That set is reset when per-height consensus state is reconstructed. Proposal intents are not in the durable journal.
- Startup requires the existing safety journal for an already-existing chain; it does not silently initialize a missing journal for a non-genesis chain.

These are useful local protections, but they do not provide an external freshness anchor and do not currently preserve proposal intent across restart.

## 3. Required journal record

The durable journal must contain a versioned proposal-intent collection. Each record must carry:

### Slot identity
- chain ID and network/domain identifier;
- validator public-key identity;
- key epoch, when a key registry and epochs are actually activated;
- height;
- round;
- operation kind, fixed to `proposal` for this record family.

### Exact request commitment
- canonicalization schema/version;
- exact canonical proposal message bytes or a durable immutable reference to them;
- canonical block bytes or immutable content reference;
- full canonical polka certificate bytes when applicable;
- block hash and polka round;
- protocol version and cryptographic suite;
- deterministic request ID;
- cryptographic digests of all referenced bytes, recomputed and checked during recovery.

A digest alone is insufficient to reconstruct a proposal after restart. If a content reference is used, its object must be committed before the journal points to it, and missing, mutable, or hash-mismatched objects must block signing.

### Lifecycle and evidence
- state: `RESERVED`, `SIGNING`, `UNKNOWN_OUTCOME`, `SIGNED`, `PUBLISHED`, or `CONFLICT`;
- verified signature bytes or a durable reference and digest, if a signature exists;
- signer identity and key epoch used;
- monotonically increasing record revision or journal sequence;
- timestamps and diagnostic metadata for audit only (never used as the source of freshness).

No private key, seed phrase, raw secret, or secret signer credential may be written to this journal.

## 4. Atomic reservation and update rules

For a slot key, reservation must be a single atomic compare-and-set operation under the journal's exclusive mutation boundary:

1. Validate request schema and canonical bytes.
2. Compute slot key and request ID using a specified, versioned canonical encoding.
3. If no slot exists, persist the complete immutable request as `RESERVED`.
4. If the exact same request exists, return the existing record for reconciliation; do not create a second intent.
5. If any committed field differs, mark/quarantine the slot as `CONFLICT` where that transition itself can be persisted safely, then reject.
6. Do not invoke a private-key operation unless durable reservation completion has been positively established.

A write error, fsync error, rename error, directory-sync error, lock uncertainty, or ambiguous persistence outcome is not success. The validator must stop signing. It must not infer that a failed call left no reservation.

Updates to signature result and publication state must also be atomic and durable. A signature returned by a signer must be verified against the exact canonical request before it can be stored as `SIGNED`. Gossip must not happen before that signed result is durably committed.

## 5. Crash-consistency matrix

| Crash/failure boundary | Required recovery behavior |
|---|---|
| Before reservation starts | No signer call is permitted; a new candidate may be assembled after normal validation |
| During temporary write | Ignore no ambiguity: validate canonical journal; quarantine if incomplete or corrupt; no signing |
| After file fsync, before atomic replacement | Determine whether canonical journal contains the reservation; if uncertain, fail closed |
| After replacement, before directory fsync | Durability is not established; fail closed and reconcile conservatively |
| After durable reservation, before signer call | Recover and use only the exact reserved request |
| During signer call | Treat result as unknown; reconcile only the exact request |
| Signer completed, response lost | Never construct a different request for that slot |
| Signature received, before result commit | Treat as unknown until exact signer reconciliation succeeds |
| Signed result committed, before gossip | Republish only the exact signed proposal |
| After gossip, before publication marker | Re-send the exact proposal; never replace it |
| Disk full, permission error, or I/O error | Stop validator signing and retain evidence for operator recovery |
| Journal corruption or missing referenced object | Quarantine; do not initialize an empty proposal-intent map |

The exact behavior of file and directory synchronization is platform/filesystem dependent. It must be tested on every supported deployment environment. A successful API call on one filesystem is not a universal proof of power-loss durability.

## 6. Locking and concurrency

The current `StorageLock` provides exclusive ownership of one local data directory. A proposal journal implementation must preserve that ownership boundary and must not create a second independent writer path.

Acceptance tests must cover:
- concurrent asynchronous calls in one process;
- two processes racing to open the same data directory;
- process death while owning the storage lock;
- stale lock directory and operator recovery;
- symlink/path replacement attempts;
- lock release failures;
- two different proposal payloads racing for one slot.

The current directory lock is not a distributed lock. It does not serialize two machines with copied data directories, shared network storage with weak locking semantics, or two independent validators configured with the same key. Those deployments must be prohibited or separately designed and verified.

Do not automatically delete a stale lock based only on PID, hostname, or age. Recovery must establish that no process owns the data directory and preserve an auditable operator action.

## 7. Versioning and migration: critical legacy ambiguity

The current journal format predates durable proposal intents. A validator may have signed a proposal under the old implementation even though no proposal intent was recorded.

Therefore:

- Adding an empty `proposalIntents` object to an existing journal is **not** proof that historical proposal slots were unused.
- Automatically upgrading a version-1 journal and immediately enabling signing could erase an unknown historical proposal-signing outcome.
- A schema migration must never silently convert unknown history into `UNRESERVED`.
- Missing, malformed, or unsupported journal versions must fail closed for validator signing.
- A migration tool must be offline/read-only by default, preserve the original journal byte-for-byte, emit a separately verifiable migration report, and never create production keys or alter Genesis.
- A safe activation policy for existing validators requires an independently reviewed procedure to establish a trusted activation boundary and deal with unresolved historical heights/rounds. This document does not choose that procedure.

Before any implementation, decide whether rollout is limited to fresh validator identities/chains, or whether a separately approved recovery ceremony can safely establish a new protection boundary for existing validators. No such choice is approved here.

## 8. Backup, restore, and coordinated rollback

A backup must include a consistent snapshot of the chain, consensus journal, and any immutable proposal objects. Backup metadata must identify chain, validator, journal schema, committed height/hash, and snapshot generation.

However, matching metadata inside the same backup is not independent freshness evidence. Restoring an old chain and its matching old journal may pass local consistency checks.

Required rules:
- Restore starts in `QUARANTINED`; validator signing is disabled.
- A local journal must never declare itself fresh merely because its chain hash matches a restored chain.
- Before signing resumes, the implementation needs an independently authenticated freshness checkpoint and a separately approved witness/quorum policy.
- If that external service is unavailable, stale, inconsistent, or unauthenticated, remain quarantined.
- Do not delete old records just because the node advanced height; retirement must be tied to a durable commit marker and preserve sufficient audit evidence.
- Recovery must be rehearsed from real backups in an isolated environment.

No witness service currently exists in the reviewed runtime path; this section is a requirement, not a claim of current protection.

## 9. Corruption, tampering, and resource limits

The implementation must reject:
- duplicate slot keys;
- non-canonical encodings;
- invalid or unknown record states;
- invalid sequence/revision regressions;
- malformed digests or request IDs;
- missing, truncated, oversized, or hash-mismatched immutable objects;
- records bound to a different chain, validator, or key epoch;
- a signature that does not verify for the exact canonical message;
- journal data with symlinks or unexpected file types.

Parsing must enforce bounded file size, record count, object size, nesting, and read time. Corruption must not trigger automatic repair by deleting unknown records or rebuilding an empty journal. Preserve the original evidence and quarantine.

## 10. Required implementation and release gates

Before a Testnet trial:
1. Canonical serialization and request-ID derivation are specified with cross-language test vectors.
2. Durable reservation and state transitions are implemented behind a disabled-by-default validator feature gate.
3. Real signer instrumentation proves no private-key call can occur before durable reservation.
4. Crash injection covers every write, fsync, rename, signer, result-commit, and gossip boundary.
5. Multi-process contention, disk-full, torn-write, corruption, symlink, and stale-lock tests pass.
6. Backup/restore drills demonstrate quarantine and independently verified freshness before signing.
7. Independent reviewers inspect storage semantics, consensus safety, canonicalization, signer idempotency, and recovery procedures.
8. The feature remains disabled until explicit Testnet approval and monitored rollout.

Mainnet requires separate governance approval, external witness evidence, prolonged adversarial Testnet operation, independent security audits, and documented recovery drills.

## 11. Explicit non-claims

This is a design contract only. It does not implement the journal, prove filesystem durability, protect against coordinated rollback, select a migration ceremony, add a witness, integrate ML-DSA into consensus, or make SmartNode immune to compromise.

No runtime code, journal file, dependencies, Genesis, Testnet/Mainnet settings, validator membership, production keys, or economic parameters are changed.
