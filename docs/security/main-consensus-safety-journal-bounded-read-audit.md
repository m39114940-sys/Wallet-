# Mainnet safety journal bounded-read audit

Status: source-level finding only. This document does not modify runtime behavior, consensus, signing, storage format, Genesis, Testnet, Mainnet, or economics.

Audited base: main at 01ef71a36001275e879b660eb71e324ea99424f0.

## Finding

node/consensus-safety.js, in ConsensusSafetyStore.load(), currently:

1. calls lstatSync() and rejects non-regular files and symbolic links;
2. opens with O_RDONLY and O_NOFOLLOW where supported;
3. compares the opened descriptor's file identity (dev and ino) against the earlier lstat;
4. reads the descriptor with readFileSync(fd, "utf8");
5. parses the complete resulting string as JSON.

The production read path does not enforce a maximum journal byte length before or during the read. The descriptor identity check prevents a path-swap from silently substituting a different inode, but it does not bound memory consumption. A locally modified, corrupted, or unexpectedly oversized journal can therefore cause excessive memory use during validator startup before schema validation rejects it (or before the process is able to continue).

This is a local storage / availability finding. It does not by itself permit forged consensus votes, bypass signature verification, or prove a remote network exploit.

## Why this matters

The journal is safety-critical: it stores validator vote intent, lock/polka information, and committed height/hash. Startup must fail closed on malformed or ambiguous state. However, failing closed after allocating an unbounded amount of memory is not sufficient protection against resource exhaustion.

The current node/storage-lock.js also uses bounded reads for its small owner file (4 KiB), demonstrating that the repository already uses size limits for another local control file. The production consensus-safety journal should have an explicit, separately justified bound.

## Retention analysis: a fixed byte cap is not yet justified

Inspection of chain/consensus.js and node/consensus-safety.js shows why simply copying the witness prototype's 1 MiB cap would be unsafe without further design work:

- MAX_ROUND_AHEAD = 100 is a relative admission window (incoming round <= current round + 100), not a lifetime or per-height maximum.
- timeout() advances the current round by one, and maybeSkip() can advance it when sufficient validator weight has spoken. There is no absolute per-height round ceiling in this path.
- Each locally signed round can persist up to two intent entries (prevote and precommit). recordVote() retains entries from prior rounds until the height changes. Therefore a prolonged non-finalizing height can grow the vote map over time.
- ensureHeight() reconstructs the starting round from the highest persisted vote round and the durable lock round. The source search found the persisted vote map consumed for this purpose in chain/consensus.js, while getVote()/recordVote() use exact round/type keys for anti-equivocation.
- The durable lock also retains a block and its polka. A valid byte budget must account for the maximum legitimate serialized block and certificate, not only the vote-map entry count.

Consequently, MAX_ROUND_AHEAD does not justify a fixed journal-size cap, and a cap copied from another local prototype could reject a legitimate long-lived validator state. This audit does not select a cap.

### Candidate direction for a separately reviewed design

A possible way to make the vote portion bounded is to formalize a monotonic per-height signing-round high-water mark and retain only the vote intents needed to resume safely at that high-water mark (including both vote types for that round), instead of retaining every earlier round forever. The current restart logic already derives its resume round from the highest persisted vote round, but this observation alone is not a proof that compaction is safe.

Before adopting this direction, a design review must prove all of the following against every signing and restart path:

1. a validator can never legitimately sign again in a round lower than its durable high-water mark;
2. a crash after advancing in memory but before recording a vote cannot cause an unsafe lower-round replay after restart;
3. compaction is persisted atomically before any later-round signature is requested;
4. the retained vote intents still prevent a conflicting retry in the resumed round;
5. the durable lock and its polka remain sufficient for safe re-proposal and lock handling;
6. no recovery, migration, sync, or test path depends on historical per-round vote entries.

If the proof is accepted, the implementation still needs a separately justified maximum for the retained lock/block/polka and a hard byte bound on the resulting canonical serialized record. If it is not accepted, the protocol needs another explicit bounded-history policy; silently dropping vote intents is prohibited.

### Existing-journal migration is a separate blocker

Compacting future writes does not shrink a journal that is already large, because the current unbounded load happens before any in-memory compaction can run. A rollout therefore cannot safely consist of "compact on write, then reject files over the new cap."

A migration design must preserve the existing journal as the source of truth, validate every retained safety invariant, and write any replacement through a crash-safe temporary-file/fsync/atomic-rename sequence. It must not delete, truncate, reset, or silently reinitialize the canonical journal. If a bounded streaming migration parser is not available, the operator-facing recovery path for an oversized legacy journal must be specified before enforcing a smaller read cap. This audit does not authorize such a migration.

## Required remediation proposal (not implemented here)

Before changing runtime code, determine a defensible maximum serialized journal size from supported vote-history and lock/polka retention behavior. Do not select an arbitrary low cap that could reject legitimate validator state.

Then implement a bounded descriptor-based read:
- inspect the opened descriptor with fstat;
- reject non-regular files and files larger than the approved maximum;
- read at most maximum + 1 bytes from the already-open descriptor (not by reopening the path);
- detect growth during reading and reject if the maximum is exceeded;
- retain the existing symlink and inode/device identity protections;
- parse JSON only after the bounded read completes;
- fail closed without resetting or deleting the existing canonical journal.

The bound must account for UTF-8 byte length, not JavaScript character count.

## Required regression tests

1. A valid journal below the limit loads successfully.
2. A journal exactly at the approved limit follows the explicitly documented boundary rule.
3. A journal one byte above the limit is rejected before JSON parsing.
4. A file that grows after the initial metadata check is rejected by the bounded read.
5. A path replacement / symlink race remains rejected.
6. Short reads are handled correctly until EOF or the maximum + 1 sentinel byte.
7. Read errors, descriptor errors, and malformed JSON fail closed.
8. The failed load does not initialize or replace the in-memory safety state.
9. The canonical journal remains untouched on every rejected-load path.
10. Existing restart, lock restoration, anti-double-sign, and crash-reconciliation tests remain green.
11. If vote compaction is selected, add crash-point tests around high-water-mark advancement, compaction persistence, and signing in the resumed round; verify that an old conflicting vote can never be signed after restart.

## Relationship to existing prototype work

The repository has separate bounded-read prototype work in the anti-rollback witness and proposal-intent test models. Those prototypes are useful design references, but they do not establish that the production ConsensusSafetyStore.load() path is bounded. The production path must be tested and reviewed independently.

## Explicit non-goals

This finding does not authorize changing journal schema/version or vote/lock semantics; clearing, migrating, truncating, or replacing validator safety journals; changing consensus quorum, signer behavior, validator keys, or witness policy; activating distributed anti-rollback witnesses; modifying ledger, supply, issuance, fees, rewards, treasury, staking, or slashing; or changing Genesis, Testnet, or Mainnet configuration.

Any runtime remediation requires a separate reviewed implementation, evidence that the chosen bound is safe for legitimate states, exact-head CI, and explicit owner approval before deployment.

## Additional protocol bounds: the lock payload has no universal configured ceiling

The journal does not contain only vote hashes. setLock() persists a deep copy of the full locked block and its prevote polka. The source-level limits currently available do not establish one universal byte ceiling for this payload:

- validateGenesis() requires at least one validator but does not impose a maximum validator count.
- blockLimits is optional in Genesis. When absent, checkBlockLimits() returns without enforcing maxTxs or maxBytes.
- MAX_BODY_BYTES in node/node.js limits an inbound HTTP request to 1,000,000 bytes, but it is not a consensus-wide maximum for every locally assembled block and every locally constructed journal record.
- A polka contains signatures from a quorum of the active validator set. Since the Genesis validator count has no configured maximum, its size has no source-established global maximum either.

Therefore, a hard-coded journal cap cannot be justified from the existing protocol constants alone. A safe design needs explicit, compatible bounds for the maximum validator set and maximum canonical block payload, or a derived per-chain bound that is enforced consistently on every path that can create or accept the locked block and polka. This audit does not propose changing Genesis values or activating new limits.

## Crash-state reasoning for vote-history compaction

The source suggests a potentially safe *vote-map* compaction rule, distinct from the unresolved lock/block/polka bound:

- ensureHeight() initializes the live round as the maximum of zero, lock.round + 1, and the highest round represented in the persisted vote map.
- Production round advancement occurs through timeout() (after the local round's prevote and precommit calls), maybeSkip() (only to a strictly greater round), or a nil-precommit quorum (to the next round). These paths do not intentionally move the live round backwards.
- vote() persists the write-ahead intent before requesting a signature. A crash after that durable write but before signing, or after signing but before gossip, therefore leaves the exact target available for retry.
- If a vote is first recorded in a round higher than every previously recorded round, the next persisted vote state could retain only intents for that highest round. On restart, ensureHeight() would still choose that highest signed round (or a later lock-derived round), not a lower one.
- If the process advanced in memory but did not sign in the new round before crashing, the persisted highest signed round remains available. Any retry in that older round must replay the exact durable target; it must not be treated as a new signing opportunity.

This is a candidate invariant, not implementation approval. Before compaction, all production paths must be proven to satisfy the monotonic-round assumptions, including signer timeouts, failed persistence, restart after setLock() but before precommit, and any future caller of vote(). The storage API should also reject a request to create a new intent below its durable high-water mark, rather than relying only on Consensus.ensureHeight() discipline. Existing same-round intents must remain immutable and replayable.

A focused crash matrix is required:
1. crash after persisting prevote intent but before signer invocation;
2. crash after signature generation but before gossip;
3. crash after setLock() but before precommit intent;
4. crash after persisting one vote type in a new round but before the other;
5. crash after a timeout's two NIL intents but before the in-memory round advance;
6. crash after maybeSkip() advances the live round but before any local vote in that round;
7. signer timeout with an unknown completion outcome;
8. persistence failure during compaction.

For every row, restart must either replay an identical already-durable vote or safely start at a round in which no lower-round conflicting signature can be produced. No recovery path may silently discard an intent that could still be signed again.

## Consequence for implementation sequencing

The safe order is not "add a byte cap first." It is:

1. establish protocol-wide maximum validator-set and locked-block/polka payload bounds, or a rigorously enforced per-chain equivalent;
2. prove and test the vote high-water-mark/compaction invariant without changing production behavior;
3. specify how oversized V1 journals are handled before enforcing a smaller load cap;
4. implement an offline, non-destructive migration/recovery path with crash-safe output and explicit operator review;
5. only then add the bounded descriptor read and exact-boundary/growth/race tests.

Until these prerequisites are satisfied, the correct validator behavior remains fail-closed on ambiguous state, and no existing journal may be truncated, deleted, reset, or automatically rewritten merely to fit a new cap.
