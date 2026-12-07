# Funds-first fail-safe policy

**Status:** Design policy for review; not implemented in consensus or runtime code.  
**Applies to:** SmartNode node, validator, wallet-signing, transaction-admission, and recovery designs.  
**Priority:** Protect user funds and ledger integrity ahead of liveness.

## 1. Safety objective

When a node cannot establish that a state transition is valid and consistent with the accepted consensus rules, it must not authorize or finalize that transition. Temporary loss of availability is preferable to accepting an invalid spend, signing conflicting history, or finalizing an ambiguous chain.

This policy does not claim that SmartNode is unhackable or that stopping a process can reverse a compromise that has already occurred.

## 2. Mandatory invariants

1. **No verification bypass:** Missing, malformed, unsupported, or failed signature verification is a rejection, never an implicit success.
2. **No silent downgrade:** A protocol-version or signature-suite mismatch must not silently fall back to a weaker algorithm. Any migration path must be explicit, authenticated, versioned, and bounded by a reviewed policy.
3. **No ambiguous finality:** A node must not finalize conflicting histories. During a network partition, it must follow the consensus safety rules and may halt finalization when the required quorum or safety assumptions are not met.
4. **No unsafe automatic recovery:** Rejoining nodes must validate chain identity, finalized checkpoints, state roots, protocol version, and validator-set transitions before resuming signing or transaction admission.
5. **Key isolation:** Validator signing keys must not be exposed to ordinary peer-facing processes. Compromise of one node process must not automatically grant access to unrelated validator or treasury keys.
6. **Bounded emergency authority:** Emergency pause or recovery controls must be authenticated, auditable, rate-limited, and unable to rewrite finalized history or arbitrarily seize user funds.
7. **Fail closed, fail visibly:** Safety-critical uncertainty stops the affected operation and emits actionable diagnostics; it must not be hidden by retries that eventually bypass validation.
8. **User asset accounting:** A pause must preserve pending transactions safely and must not silently discard, duplicate, or reorder confirmed state transitions.

## 3. Threat scenarios and required behavior

| Scenario | Required safe behavior |
|---|---|
| Peer-to-peer network interception or spoofing | Authenticate peers where configured; validate every message and consensus proof; reject unauthenticated state changes. |
| Network partition | Do not finalize conflicting histories; stop finalization when safety thresholds are not met. |
| Validator process compromise | Isolate the affected validator; revoke or rotate credentials through an authenticated procedure; preserve evidence. |
| Suspected signing-key theft | Stop that key from signing through the defined validator-set/key-rotation procedure; do not assume deleting a local file revokes a copied key. |
| Signature verification error or unsupported algorithm | Reject the affected operation; do not fall back silently. |
| Conflicting checkpoints or state roots | Quarantine the node and require deterministic, independently verifiable recovery. |
| Denial-of-service or resource exhaustion | Apply bounded resource controls; availability may degrade, but validation and authorization must not be skipped. |

## 4. Pause and recovery model

The implementation design should distinguish at least these states:

- **NORMAL:** all required safety checks pass.
- **DEGRADED:** non-critical peer or service failures exist; only operations proven safe by policy may continue.
- **HALT_FINALITY:** no new finality or validator signing while consensus safety cannot be established.
- **QUARANTINED:** local state, keys, software integrity, or checkpoints are suspect; no signing and no automatic rejoin.
- **RECOVERY_REVIEW:** independent validation and authorized recovery steps are underway.

Transitions must be explicit and monotonic toward safer states when uncertainty increases. Returning to NORMAL requires fresh checks and auditable authorization; a timeout alone is never sufficient.

## 5. Required tests before implementation approval

- Partition and delayed-message tests demonstrating no conflicting finality.
- Conflicting validator-signature tests and equivocation evidence handling.
- Invalid, truncated, replayed, wrong-chain, and wrong-protocol transaction tests.
- Key-compromise simulations demonstrating isolation and safe rotation.
- Restart/rejoin tests with stale, divergent, or corrupted local state.
- Resource-exhaustion tests demonstrating that rate limiting never disables authorization checks.
- Recovery drills proving that a paused network can resume without changing finalized user balances.
- Independent review of emergency controls, validator-set changes, and treasury authority.

## 6. Local journal trust boundary

The durable anti-equivocation journal protects against ordinary process crashes and detected persistence failures, but a local JSON file is not tamper-proof against an attacker with sufficient filesystem or host privileges. File permissions, atomic rename, fsync, and a process lock do not provide hardware-backed integrity or prevent a privileged attacker from restoring an older copy.

Before production validator deployment, the project must choose and validate a stronger trust model, such as a hardware-backed monotonic counter / protected signing boundary, a remote anti-equivocation witness, or another independently reviewed mechanism. Key rotation, journal migration, backup restoration, and disaster recovery must preserve anti-equivocation guarantees. If journal integrity or freshness cannot be established, the validator must remain quarantined and must not sign.

The current node implementation does not yet provide an OS/HSM-backed validator key store. This is a production-readiness blocker, not a feature that documentation can solve.

## 7. Explicit non-goals and safeguards

- A pause mechanism is not a substitute for Byzantine fault-tolerant consensus.
- A network-wide pause must not be triggered by a single unauthenticated peer or a single easily spoofed alert.
- No emergency operator may unilaterally rewrite finalized blocks, mint funds, transfer user balances, or bypass normal signature checks.
- This policy does not authorize changing Testnet or Mainnet parameters, Genesis, consensus, wallet formats, or production signing behavior.

## 8. Release gate

No production activation is permitted until the policy has been mapped to concrete code paths, threat-modeled, tested under adversarial conditions, independently reviewed, and approved through the project's release process. Documentation alone is not evidence that the controls exist in code.
