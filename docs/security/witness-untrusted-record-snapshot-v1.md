# Witness v2 untrusted-record snapshot hardening

## Threat

Witness v2 authorization and quorum code receives operation records, authority responses, receipts, and checkpoint records from injected providers or persistence callbacks. JavaScript property reads, object spread, and `structuredClone()` can invoke accessor getters. A hostile or malformed object could therefore execute code while being copied or validated, before the intended schema and signature checks complete.

## Controls added

`node/witness-safe-record.js` provides three narrow primitives:

- `clonePlainData`: descriptor-first recursive snapshot for bounded JSON-like data. It rejects accessors without invoking them, hidden/non-enumerable properties, symbol keys, sparse or decorated arrays, cycles, custom prototypes, unsupported values, and over-limit nesting, node counts, arrays, or strings. Returned snapshots are deeply frozen.
- `readOwnDataProperties` / `readOwnDataProperty`: read only own data descriptors and reject accessor-backed request fields.
- `readDataMethod`: resolves own or prototype data-method descriptors without invoking accessor-backed methods. This permits class-based clients with ordinary prototype methods.

The primitives are applied to:

- Witness quorum coordinator request objects, pinned authority configuration, authority responses, and persisted checkpoint records.
- Witness v2 INTENT operation snapshots, authority reservation responses, and coordinator certificates.
- Witness v2 RESULT operation snapshots, loaded checkpoint records, and coordinator certificates.

## Security behavior

Malformed data fails closed before it can advance an authorization phase, count as a receipt, or be treated as a durable checkpoint. The helper does not replace cryptographic receipt verification, operation binding, authority-set pinning, provider idempotency, or an independently operated anti-rollback store.

## Important boundary

JavaScript `Proxy` traps can run during reflection operations such as `Object.getPrototypeOf` and `Object.getOwnPropertyDescriptors`. These helpers are not a sandbox against hostile proxies. At an actual process/network boundary, decode bounded serialized data (for example, strict JSON) into ordinary records before calling these APIs; do not pass arbitrary executable objects from an untrusted plugin or same-process extension.

This change does not wire Witness v2 into `ValidatorSignerJournal.signOne()`, does not call a key provider, and does not change consensus, quorum thresholds, Genesis, Testnet/Mainnet, staking, rewards, fees, or economic parameters.
