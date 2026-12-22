# Witness authority high-water checkpoint store

Status: wired into the preflight coordinator; not wired into the signer journal or production CLI.

Issue: #239, blocking work item 1.

## Purpose

`node/witness-authority-highwater-store.js` stores the signer-side high-water
checkpoint for the four pinned Witness v2 authorities. Each accepted authority
record binds:

- `authorityId`
- `authorityKeyId`
- `authoritySetVersion`
- `statementSequence`
- `checkpointHash`

`checkpointHash` is SHA-256 over a domain separator and the canonical signed state
payload. A change to the challenge, operation binding, generation, journal digest,
fence, phase, result digest, statement sequence, or audit checkpoint changes the
hash.

## Interface

`createWitnessAuthorityHighWaterStore({ authoritySet, anchor })` pins four unique,
unrevoked authorities and a positive authority-set version. `anchor` must expose:

- `read()`: returns the stored checkpoint state, or `null`/`undefined` when empty.
- `compareAndSet({ expected, next })`: atomically compares the stored value with
  `expected`, writes `next` only on an exact match, and returns `true` only after
  a durable commit. Any other result is treated as an uncertain or failed commit.

The store has three methods:

- `initialize()`: persists the all-zero, key-bound initial state with a
  `null -> initial` compare-and-set. Callers must use it only for first-time setup;
  they must not call it as recovery. After initialization, `load()` and `commit()`
  fail closed while the anchor state is missing.
- `load({ trustedState })`: validates the stored state, requires all four
  authorities, and optionally compares it with an independently trusted prior
  state. A lower sequence fails with
  `WITNESS_AUTHORITY_HIGHWATER_STALE_RESTORE`; a same-sequence hash change fails
  with `WITNESS_AUTHORITY_HIGHWATER_EQUIVOCATION`.
- `commit({ expected, updates })`: validates one to four authority updates and
  advances them with one atomic compare-and-set. It rejects rollback, identical
  replay, same-sequence equivocation, unknown authorities, duplicate updates, key
  changes, version changes, and malformed hashes before calling the anchor.

## Failure behavior

All failures throw an error with a stable `WITNESS_AUTHORITY_HIGHWATER_*` code.
CAS conflict, CAS throw, a false result, or a non-`true` result never returns a
successful checkpoint. A crash after a lost response leaves the operation
recoverable only by reloading the anchor and reconciling the same operation.

## Trust-anchor boundary

The store provides binding, validation, and compare-and-set orchestration. It
does not make an ordinary file, PostgreSQL row, database backup, or authority
database rollback-resistant. If the anchor itself is restored to an older state,
detection requires an independently trusted `trustedState` source. A missing or
deleted anchor state makes `load()` and `commit()` fail closed; an explicit
`initialize()` can create a fresh checkpoint on an empty anchor, so operators
must not use it as a recovery path.

The store is a required input of `node/witness-authority-preflight.js`: preflight
loads bound records, derives its high-water sequences from them, commits new
records with their payload hashes, and fails closed when load or commit fails.

Production signing remains disabled. A deployed monotonic trust anchor,
provider-side key idempotency and fencing, journal/CLI integration, and
independent security review are still required before production use.

## Tests

`tests/witness-authority-highwater-store.test.js` covers record binding, missing
and deleted state, rollback, same-sequence equivocation, replay, key/version and
authority identity changes, CAS races, false/thrown/uncertain CAS results, stale
anchor restore, payload hash binding, accessor-backed hostile inputs, and invalid
authority sets or anchor interfaces.
