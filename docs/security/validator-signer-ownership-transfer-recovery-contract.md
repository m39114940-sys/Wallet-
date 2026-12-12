# Validator signer ownership transfer and recovery — security work card

**Status:** release-blocking design contract; no transfer API or production activation is implemented by this document.

Related: issue #216, issue #211, and `docs/security/production-signer-per-operation-fencing-gate.md`.

## Current behavior verified in source

The Witness record is validator-scoped by `(chainId, validatorPublicKey)`. Its active record is bound to one `signerInstanceId`. The current service:

- rejects reads from a different signer instance with `WITNESS_OWNER_MISMATCH`;
- rejects journal advances from a different signer instance;
- rejects a new enrollment when a record for the validator already exists under another signer instance;
- exposes `read`, `enroll`, and `advance`, but no ownership-transfer operation.

This is fail-closed against silent replacement, but it is not a complete handoff or recovery protocol. In particular, the existing `generation` is tied to journal digest changes and must not be silently repurposed as a signer ownership epoch.

## Required state separation

Keep these monotonic domains distinct:

1. **Journal generation:** version of the validator signer journal commitment.
2. **Ownership epoch:** version of the authorized signer instance/key-use authority.
3. **Witness policy generation:** version of the trusted Witness membership and authorization policy.
4. **Operation sequence:** durable ordering of transfer/enrollment/revocation audit events.

A transfer must not reset or rewrite the journal high-water history. A new signer instance inherits the existing validator history only after authenticated reconciliation.

## Transfer state machine (normative target)

Suggested states:

- `ACTIVE(owner, ownershipEpoch)`
- `TRANSFER_PREPARED(operationId, oldOwner, newOwner, nextEpoch)`
- `TRANSFER_COMMITTED(operationId, newOwner, nextEpoch)`
- `RECOVERY_REQUIRED` for unresolved or contradictory outcomes
- `REVOKED` for an explicitly disabled validator signer

Allowed transitions are monotonic. There is no automatic rollback from a committed epoch to an earlier owner. A prepared but unresolved transfer must not authorize either a new owner or an old owner to make an unproven transition.

### Authorization

The governance decision for operator quorum / dual control is intentionally open and must be selected before implementation. The final policy must be independent of the signer host and its local credentials. A caller-provided boolean or ordinary string token is not sufficient evidence unless the configured approval authority independently authenticates and authorizes it.

The transfer authorization must bind at least:

- chain ID and validator public key;
- old and proposed signer instance identities;
- current and next ownership epochs;
- Witness policy generation;
- unique operation ID;
- reason / recovery case identifier;
- expiry and anti-replay context;
- approvals and authenticated operator identities.

### Atomic commit and retries

The Witness backend must provide linearizable durable compare-and-set semantics across failover and restore. The transfer record must be committed atomically with its audit sequence and receipt.

Exact retries with the same operation ID and byte-identical request return the same committed result. Reuse of the operation ID with any changed field is rejected. A lost response is resolved only by authenticated read-back of the exact operation ID and exact prior/desired state. Any third state, stale policy, quorum disagreement, or unavailable read-back enters `RECOVERY_REQUIRED`; never guess.

## Critical boundary: old key must actually be fenced

Updating Witness state is not enough if an old process retains an exportable private key. The old host could continue signing while partitioned or bypass the HTTP service entirely.

Before a new owner is allowed to sign, the actual key-custody boundary must enforce the higher ownership epoch atomically with key use. Acceptable deployment candidates require independent review (for example, a non-exportable HSM or isolated signing gateway with rollback-resistant shared fencing state). A software provider that accepts only `signMessage(preimage)` cannot enforce this contract and remains test/development-only.

If the platform cannot prove that the former owner has lost key-use capability, the safe outcome is to halt validator signing and perform a separately governed key rotation/recovery. Do not claim that deleting a local file, revoking an mTLS certificate, or changing a Witness database row revokes a copied private key.

## New-owner admission sequence

1. Keep all signing disabled for the new instance.
2. Authenticate the transfer receipt and current Witness policy generation.
3. Verify the old owner is fenced at the key-use boundary at the committed epoch.
4. Read and reconcile the complete signer anti-equivocation history, chain replay state, and consensus safety state.
5. Verify validator key identity and key epoch; any key rotation follows a separate approved migration.
6. Persist and fsync the new local journal only after the external authority confirms the intended enrollment/transfer state.
7. Re-read Witness and local state to detect concurrent changes.
8. Enable signing only when all checks agree and the provider itself enforces the current epoch for every operation.

This sequence is a target contract, not an implemented CLI workflow.

## Required adversarial tests

- old owner signs after a higher ownership epoch is committed;
- old owner remains partitioned while transfer completes;
- old owner reconnects with stale memory, credentials, and disk snapshot;
- two transfers race from the same prior epoch;
- same operation ID is retried exactly and with altered fields;
- response is lost before and after durable commit;
- Witness quorum loss, stale/forked view, rollback, or policy-generation change;
- crash at every transition boundary;
- new owner has missing, truncated, stale, or conflicting journal/history;
- key rotation and HSM/provider replacement preserve both ownership epoch and consensus high-water marks.

Every test must assert that no unauthorized signature is emitted, not merely that the HTTP request is rejected.

## Explicit decisions still required

- Independent Witness deployment and failure-domain topology.
- Witness membership/bootstrap and policy-generation rotation.
- Operator approval threshold and emergency recovery authority.
- Key custody technology and evidence format for atomic fencing.
- Whether an irrecoverably lost key requires validator removal/re-admission or an approved key migration.

Do not invent these policy values in implementation. Until decided and independently reviewed, no production transfer endpoint should be exposed.

## Release gate

Issue #216 is complete only when the backend, authenticated transfer protocol, key-boundary enforcement, new-owner reconciliation, and multi-host adversarial tests are implemented and independently reviewed. Keep production signing disabled; do not change consensus, Genesis, Testnet, Mainnet, or real-fund behavior as part of this work.
