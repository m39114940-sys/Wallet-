# Independent Witness quorum: security profile proposal

Date: 2026-12-12  
Status: **design proposal only; not implemented or consensus-approved**  
Related: Issue #206; PR #218.

## 1. Security objective

A single compromised Witness database, Witness application host, or cloud account must not be sufficient to authorize a validator signing transition. Witnesses provide an external anti-rollback authorization signal; they do not replace consensus validation, validator key custody, or the signer's local durable journal.

This profile is a proposal for review. It does not change Genesis, consensus rules, validator weights, block format, or Mainnet parameters.

## 2. Proposed fault model and quorum

For an initial Byzantine fault model of at most one compromised or malicious Witness operator:

- Deploy four Witness authorities: W1, W2, W3, W4.
- Require matching authorization from **3 of 4** authorities for each state-changing signer operation.
- A valid response must be cryptographically authenticated and bound to the exact chain ID, validator public key, signer instance, operation ID, request digest, expected generation/digest, next generation/digest, and fencing epoch.
- Each authority must maintain its own durable, monotonic operation ledger and independently reject conflicting transitions.
- No two authorities may share the same cloud root account, database administrator, runtime secret, or deployment control plane.
- At least one authority should be operated by an independent organization/provider; geographic separation alone is not administrative independence.

For any two 3-of-4 quorums, their intersection contains at least two authorities. Under the stated assumption that at most one authority is Byzantine and honest authorities durably refuse conflicting transitions, the intersection contains at least one honest authority. This intersection argument is a necessary safety property, not a complete Byzantine consensus proof.

The 3-of-4 threshold tolerates one unavailable authority while retaining signing availability, provided the remaining three can communicate and agree. If fewer than three authorities can produce matching, valid results, signing stops. Do not lower the threshold during outage.

If the threat model later permits two Byzantine authorities, this four-node profile is insufficient. Recalculate the quorum and protocol rather than changing a configuration value informally.

## 3. Exact operation protocol

For every operation:

1. The signer creates one cryptographically random operation ID and canonical request digest, then durably records them locally before contacting Witnesses.
2. It sends the identical request to all four authorities over mutually authenticated channels.
3. Each authority authenticates the signer identity and verifies that the operation ID is either new or an exact retry with the same digest.
4. Each authority durably reserves the operation as PENDING before acknowledging acceptance.
5. Each authority independently checks its prior generation, journal digest, signer instance, and fence epoch. It must not accept a conflicting pending operation.
6. Each authority commits the exact transition and immutable receipt atomically in its own durable ledger, or records a terminal rejection. No authority may later reverse a terminal outcome.
7. The signer verifies three matching committed receipts, including all identity and transition fields, and verifies that the three signer identities are distinct and belong to the pinned authority set.
8. Only then may the signer proceed to the private-key operation, according to the two-stage intent/signature protocol in the operation-ledger contract.
9. The final signature/result must itself be committed as the matching operation outcome to the required quorum before it is returned to the caller.

The implementation must specify the precise two-stage state machine for intent and signature result; a receipt for intent must never be misinterpreted as authorization for an unrelated signing message.

## 4. Split-brain, delay, and recovery

- A timed-out operation is retried only with the same operation ID and identical digest.
- PENDING, unavailable, conflicting, stale, or unverifiable responses never count toward quorum.
- NOT_FOUND from one authority does not cancel a request accepted by another authority.
- The signer must resolve the same operation ID with all reachable authorities and remain faulted until a safe terminal outcome is proven.
- An authority restored from backup must not rejoin signing quorum until it reconciles its ledger against independent signed checkpoints and the other authorities. If it cannot prove that it has not forgotten an acknowledged operation, it remains quarantined.
- A delayed or partitioned authority must enforce fencing and reject stale epochs after recovery.
- No emergency mode may reduce quorum or bypass the local signer journal.

## 5. Trust roots and receipt format

Each signer pins a versioned authority set containing:
- authority identifier;
- signing public key and certificate constraints;
- operator/security-domain identifier;
- endpoint identity and transport policy;
- activation and revocation metadata.

A receipt must be signed by the authority key and contain:
- protocol and authority-set version;
- authority ID;
- chain ID and validator public key;
- signer instance ID;
- operation type and operation ID;
- canonical request digest;
- previous and resulting generation/digest;
- fencing epoch;
- terminal status and stable reason/result;
- durable audit/checkpoint reference.

The signer must reject duplicate authority IDs, wrong protocol versions, unknown or revoked keys, malformed fields, mismatched request digests, stale generations, and inconsistent receipts. JSON object ordering must not be used as a substitute for a specified canonical encoding.

## 6. Database and host compromise containment

The PostgreSQL database is one authority's persistence layer, not the authority quorum. A database superuser can bypass table triggers; therefore:
- use distinct cloud accounts and independent operator credentials;
- keep validator private keys outside Witness databases and general-purpose Witness hosts;
- export signed checkpoints to separately administered append-only storage;
- alert on privileged role changes, backup deletion, snapshot restore, key rotation, and network policy changes;
- keep application and database audit streams outside the same administrative domain;
- treat an authority as compromised and revoke/quarantine it when integrity cannot be established.

A single compromised authority must not be able to forge the other two receipts required for quorum. Compromise of two authorities exceeds this profile's fault assumption and must be treated as a safety incident requiring signing halt and recovery.

## 7. Availability and cost trade-off

This design deliberately prefers safety over availability:
- four independent authorities increase operational cost and complexity;
- three matching authorities are required to sign;
- a network partition may halt signing even when the blockchain can continue validating already committed blocks;
- observers and relays may continue operating, but they must not bypass signer authorization.

Do not promise continuous validator signing during a Witness outage. Safe refusal is expected behavior.

## 8. Required verification before implementation approval

- Formal state-machine review and quorum-intersection proof for the exact protocol.
- Model-based tests for concurrent conflicting operations, delayed messages, partitions, split-brain, duplicate requests, and authority replacement.
- Crash and failover injection at every durable transition.
- Backup/restore tests proving stale authorities are quarantined.
- Independent key-management and cloud-account compromise exercises.
- Receipt canonicalization and signature test vectors across independent implementations.
- Signer tests proving fewer than three matching receipts never invoke the private-key provider and never return a signature.
- Independent security review.

## 9. Explicit non-goals and release gate

This proposal does not:
- make AWS RDS itself Byzantine fault tolerant;
- claim that four endpoints under one administrator are independent;
- change SmartNode consensus or Genesis;
- activate production signing;
- establish that the existing signer code enforces a quorum.

Keep production signing disabled until the protocol is approved, implemented end-to-end, and passes the required independent verification.
