# SmartNode security stage gates — 2026-12-21

## Scope and baseline

This is an evidence-based status snapshot, not a production-readiness certification.
Audited base: `main` at `e342c2a1286a7b3428851314a4c28463c9940bf5`.
No Genesis, consensus activation, validator membership, reward, fee, issuance, Testnet, or Mainnet parameters are changed by this report.

A feature in an open pull request is **not** counted as present in `main`, integrated, or production-ready.

## Stage status

| Stage | Evidence at audit time | Status | Required exit gate |
|---|---|---|---|
| Validator signing / Witness | PR #395 adds adversarial tests and hardens a Witness v1 state verifier. It explicitly preserves the fixed four-authority / 3-of-4 contract and says production signing is unchanged. | Partial; integration unproven | Trace every production signing request through one verifier; prove no bypass path; test signer crash/restart, concurrent requests, stale state and rollback; CI on exact head. |
| P2P admission / anti-replay | PR #393 adds Hashcash, a durable append-only replay ledger and a composed gate. It targets the preceding `security/p2p-admission-hashcash-v1` branch rather than `main`. Its own limits say single process/single writer, no anti-rollback anchor, and no wiring into discovery, handshake, gossip or RPC. | Building blocks only | Add robust cross-process transactional uniqueness; add an independent anti-rollback high-water anchor; connect the gate to each expensive ingress path before allocation/CPU work; test crash/fsync/disk-full/concurrency/restore. |
| Mining P2P | PR #400 defines strict envelopes for six work message types. Its own description says no live P2P transport or block-production integration and replay protection is in-memory/local. | Protocol contract only | Integrate with authenticated transport; persist or otherwise safely scope replay protection; derive target from local chain state; rebuild candidate locally; verify PoW and ordinary block/consensus rules; multi-node partition/replay/flood tests. |
| Validator selection / audit | PR #398 contains a deterministic toy simulation and a design proposal. It explicitly is not a beacon, BFT proof or network integration test. | Design/simulation only | Specify an unpredictable, bias-resistant, domain-separated randomness beacon; prove committee safety/liveness under adversarial stake; define rotation, fallback, auditability and privacy; run adversarial multi-node simulations before consensus integration. |
| Economics | PRs #394 and #399 contain simulation/documentation and identify unresolved payout/precision/runtime mismatches. They do not change production settlement. | Simulation only | Resolve ledger precision/versioning; commit payout identity into versioned work/block data; deterministic miner/validator settlement and no double pay; supply conservation and stress tests; owner approval before activation. |
| Post-quantum security | No production-wide post-quantum migration is established by the reviewed evidence. Existing Ed25519/TLS paths must not be described as post-quantum. | Not complete / not verified | Select reviewed hybrid KEM and signature profiles; version wire formats and key IDs; define downgrade resistance, migration/rotation and recovery; benchmark constrained phones; interoperability and cryptographic review. |
| Mobile / desktop node admission | Current architecture distinguishes neither a complete, enforced device capability policy nor a verified secure enrollment lifecycle across phone, desktop and server classes in the reviewed evidence. | Not complete / not verified | Define light client, relay, miner and full validator roles; capability/resource checks; permission-minimal sandboxing; secure enrollment/revocation; battery/thermal/network limits; device-compromise containment. |

## Cross-cutting safety requirements

1. Keep untrusted parsing and cheap size/rate checks ahead of expensive cryptography, disk, state replay and execution.
2. Bind every signed or replay-protected message to chain ID, Genesis hash, protocol version, purpose, sender identity, sequence/nonce and expiry.
3. Treat durable writes as safety-critical: uncertain write/fsync outcome poisons the component and stops authorization.
4. A local hash chain detects edits but does not prevent restoring an older valid backup. Anti-rollback needs an independent anchor or witness.
5. Random sampling is supplemental only. Every transaction and every block must still receive deterministic full validation.
6. A validator's network identity may be pseudonymous, but accountability, stake ownership, slashing evidence and key rotation must remain verifiable under a defined privacy model.
7. A successful unit test is not a BFT proof, external audit, production deployment test or Mainnet readiness result.

## CI and verification policy

At this snapshot, the exact-head Test suite, CodeQL, Semgrep and OSV workflows succeeded for PRs #393, #394, #395, #398 and #400. These successes verify those submitted commits against their configured CI jobs only; they do not close the integration, rollback, BFT, deployment or production-signing gaps listed above. PR #401's description reports 1,247 passing tests, but all four exact-head workflows (Test suite, CodeQL, Semgrep and OSV) returned `action_required`; therefore that reported count is not independently confirmed by GitHub Actions. PR #402's workflows were initially queued/in progress on its first commit; the subsequent documentation-only commit did not produce a new workflow run in the observed results.

- Require checks for the exact PR head SHA, not a previous commit or a PR description's test count.
- Review the complete required workflow set, including Node tests, integration tests, PostgreSQL tests where applicable, Semgrep, CodeQL and dependency scanning.
- Treat skipped, action-required, missing or stale checks as not verified.
- Run multi-process and multi-host tests for replay/admission; single-process unit tests cannot establish cross-process atomicity.
- Do not merge or activate any stage solely because its draft PR is mergeable.

## Immediate no-go conditions

Mainnet remains **NO-GO** while any of the following remain true:
- production signing can bypass the intended Witness verifier;
- P2P admission does not have atomic replay protection and rollback resistance;
- mining messages are not integrated with authenticated transport and ordinary block validation;
- consensus randomness/committee selection lacks a defined, reviewed safety argument;
- payout identity and deterministic reward settlement are not part of versioned consensus data;
- the claimed post-quantum and device-security properties are not implemented and tested end to end.

## Session conclusion

This report intentionally records blockers rather than promoting isolated draft components to completed stages. It does not certify the repository as secure and does not authorize deployment with real funds.
