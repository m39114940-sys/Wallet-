# Witness v2 signing gate

**Status:** implemented and tested. Not yet composed into the signer CLI process.
**Module:** `node/witness-v2-signing-gate.js`. **Tests:** `tests/witness-v2-signing-gate.test.js`.
**Reference:** issue #239.

## The gap this closes

The Witness v2 stack verifies fresh 3-of-4 authority authorizations (preflight, quorum
coordinator, intent and result authorization, key invocation boundary). What was missing is
enforcement: the signer process still reaches its journal through the legacy single-witness path,
which `node/signer-cli.js` guards with `SIGNER_WITNESS_V2_RUNTIME_REQUIRED` and permits only when
`--allow-legacy-witness-v1` is set in a test environment. Nothing forced a signature to pass
through the verified quorum.

The gate is that enforcement seam. It implements the same `sign(message)` contract the remote
signer service already calls, so it can stand in front of the journal without changing the service
or the transport.

## Rules it enforces

1. One operation at a time, opened with a fixed `operationId`.
2. Both the intent and the result authorization must verify before a message is signed, so a
   cached, partial or stale quorum never reaches the key provider.
3. The message digest must equal the digest the operation committed to, which keeps every signing
   stage bound to one operation identifier.
4. An operation whose outcome is unknown blocks every new operation until startup reconciliation
   resolves it, so the signer cannot open an alternative operation to route around a lost answer.

## Why it is safe to merge now

- It is a new module. Nothing imports it yet, so no existing path changes behaviour.
- It holds no key, opens no socket and calls no provider: it delegates to the journal, which keeps
  its own anti-equivocation guarantees.
- Verification functions are injected and default to the real Witness v2 assertions, so tests need
  no live authorities.

## What remains before the signer can run it

1. **Compose it in the CLI:** construct the four authority clients, the preflight and the quorum
   coordinator, then pass the gate to `RemoteValidatorSignerService` in place of the raw journal,
   and drop the legacy flag from the production path.
2. **Map reconciliation:** on startup, feed `signer-startup-reconciliation.js` outcomes into
   `resolve()` so a blocked gate clears only on durable evidence.
3. **Independent deployments:** four authority databases, keys and backups on separate hosts, plus
   the independent monotonic trust domain the integration contract requires.
4. **Failure tests on a live signer:** connection loss, lost response, restart, and restoring an
   old backup of one authority.
