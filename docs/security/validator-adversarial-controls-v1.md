# Validator adversarial controls and anti-manipulation protocol (design v1)

## Status and safety boundary

This is a security design and acceptance-test specification only. It does not change consensus, validator eligibility, stake balances, slashing, rewards, committee selection, Genesis, Testnet, or Mainnet. It must not be interpreted as proof that the current network resists collusion.

The existing consensus commit rule remains strictly greater than two-thirds of total voting weight. No code path may lower quorum, switch committees, or accept a conflicting block merely to restore liveness.

## Security objectives

1. A validator or coalition below the configured quorum cannot finalize an invalid state transition.
2. A validator cannot obtain multiple votes from duplicate keys, duplicate registry entries, or multiple aliases for one verified operator identity.
3. Equivocation and objectively provable protocol violations are attributable, reproducible, and handled deterministically.
4. Censorship, withholding, and network outages may reduce liveness, but must not silently weaken safety.
5. Stake, reputation, and operator diversity must not be treated as interchangeable evidence.
6. Every penalty, reward hold, appeal, and eligibility change must be derived from finalized, authenticated evidence and committed atomically by consensus.
7. A compromised committee cannot rewrite historical evidence, erase a slash, or replay an old reward claim.

## Adversary model

Assume attackers may control validator keys, multiple nominal validator accounts, network relays, some fixed operators, some community operators, or a combination. They may bribe validators, selectively disconnect peers, censor transactions, delay messages, exploit partitions, rotate keys, restore old backups, submit conflicting votes, and coordinate timing.

Do not assume that a distinct key, IP address, cloud account, organization label, stake address, or self-declared group commitment represents a distinct independent operator. Independence is an evidence-backed governance claim, not a property inferred from key count.

## Required controls by attack class

### 1. Double-signing and equivocation

- Define a canonical vote digest containing chainId, protocolVersion, height, round, step, blockId, committeeSnapshotRoot, and validator identity.
- A validator signing two conflicting block IDs for the same chain/height/round/step is objective equivocation evidence.
- Persist a monotonic signing lock before key invocation. The lock must be enforced at the signing boundary, not only in a process-local journal.
- Include both conflicting signed messages, their domain-separated digests, membership proof, and finalized committee snapshot in the evidence package.
- Reject duplicate evidence and replay by evidenceId; preserve evidence inclusion and resolution in the validator registry root.
- Slashing must be deterministic and bounded by a versioned policy. Never slash from an unsigned accusation or caller-supplied boolean.

### 2. Quorum collusion and committee capture

- Derive committee membership from a finalized, immutable eligible-validator snapshot and an unbiased, verifiable randomness protocol.
- The selection transcript must bind chainId, epoch, height/round, snapshot root, randomness round, and protocol version.
- Reject duplicate validator IDs and duplicate canonical operator groups before applying voting weights.
- Keep the current >2/3 weighted quorum. If the quorum cannot be reached, halt finalization; never auto-fallback to a smaller committee or threshold.
- Run explicit coalition tests for 4/8, 5/8, 6/8 and unequal weights. In the equal-weight eight-member example, 6/8 can meet >2/3; therefore four fixed plus two community members can finalize. This is a real trust assumption, not solved by labels.
- Until group independence has a verified attestation path, treat group membership as UNKNOWN and do not claim fixed/community separation.

### 3. Sybil identities and operator concentration

- Registration must bind validator key, operator key, chainId, and a canonical operator identity attestation.
- A hash of a self-asserted identity is not identity proof and does not stop one person from creating many claims.
- Establish an explicit admission authority and attestation policy: issuer trust, evidence type, uniqueness scope, expiry, revocation, key rotation, appeal, and audit history.
- Enforce validator-count and operator-group weight caps against consensus-verified groups, not client labels or IP heuristics.
- If the attestation is missing, expired, conflicting, or unverifiable, mark the group UNKNOWN and apply the conservative policy (no diversity credit; no cap bypass).
- Do not use trust scores to manufacture operator independence or to increase quorum weight.

### 4. Censorship and transaction exclusion

- Make transaction ordering and inclusion rules deterministic and auditable.
- Record finalized proposal contents, mempool observation windows, valid transaction proofs, and exclusion reasons where protocol rules permit.
- Distinguish invalid transactions, fee-policy rejection, capacity limits, and deliberate censorship.
- A censorship penalty requires a reproducible proof under a published rule (for example, a signed proposal omitting a transaction that was demonstrably eligible under the same deterministic ordering policy). Network gossip absence alone is not proof.
- Provide bounded inclusion guarantees only where the protocol can prove eligibility and availability; do not promise inclusion during partitions.

### 5. Withholding, selective signing, and liveness attacks

- Track missed duties only against a finalized duty assignment and a published deadline/clock rule.
- Separate attributable refusal from network outage, client crash, hardware failure, and partition; avoid automatic severe slashing based only on non-response.
- Use progressive, bounded consequences: warning/temporary eligibility reduction, then jail or stake penalty only when evidence meets the policy threshold and appeal is available.
- No timeout may lower the quorum or cause an alternate unverified signer to be substituted mid-round.
- Provide recovery through a new round or later height with the same safety threshold.

### 6. Bribery and off-protocol collusion

- Treat bribery as difficult to prove cryptographically. Do not claim that stake or reputation alone prevents it.
- Reduce bribery leverage through per-height committee sampling, short-lived signing intents, independent operator controls, transparent finalized votes, and verifiable conflict evidence.
- Protect validator keys with separate operator and validator credentials, hardware-backed signing where available, restricted key use, rotation, and incident revocation.
- Do not expose private operational metadata, home addresses, personal identifiers, or secret keys in public registry data.
- If a validator is suspected but there is no objective evidence, use transparent governance review and temporary safeguards only under a defined, appealable emergency rule.

### 7. Randomness manipulation and proposer grinding

- Do not use public height/round hashes as if they were unpredictable VRF output.
- Use a specified distributed randomness beacon with commit/reveal or threshold-VRF design, domain separation, anti-last-revealer protections, and deterministic verification.
- Bind the beacon output to a finalized snapshot and protocol domain; reject stale, duplicate, malformed, or wrong-epoch proofs.
- Specify how withholding, selective reveal, beacon restart, and multiple candidate grinding are handled. A missing reveal must not let one participant choose among favorable outputs.
- Committee selection must be reproducible by every honest node from the same finalized inputs.

### 8. Stake manipulation, borrowed stake, and flash concentration

- Define stake ownership, activation delay, unbonding delay, delegation aggregation, and snapshot timing.
- Count delegated stake at the canonical operator/group boundary for concentration controls where identity evidence supports it.
- Prevent same-epoch stake-in / vote / stake-out cycles from changing the active committee.
- Keep reward eligibility and voting weight separate: reputation cannot mint stake or silently increase consensus weight.
- Slashing cannot exceed the policy-defined slashable balance; pending appeal and unbonding semantics must be explicit.

### 9. Evidence, appeal, and governance capture

- Every evidence item must include a canonical schema version, chainId, validatorId, offense type, signed artifacts, committee snapshot proof, observed height/round, evidence hash, and verifier result.
- Evidence verification must be deterministic across nodes. Unknown evidence types fail closed and cannot trigger penalties.
- Evidence inclusion, pending status, final decision, appeal outcome, and policy version must be committed to consensus state.
- Appeals must be time-bounded, independently reviewed, and unable to erase original evidence; successful appeals append a reversal record.
- Emergency governance must be time-limited, publicly logged, and unable to retroactively rewrite finalized signatures or bypass quorum.

### 10. Registry privacy and validator data protection

- Store only the minimum public data needed for consensus and accountability.
- Encrypt private operational records with authenticated encryption and context-bound AAD; keep keys outside the repository and application database in a KMS/HSM or equivalent secret manager.
- Separate public commitments from private evidence. Publish salted/opaque commitments where disclosure would expose personal or infrastructure data.
- Key rotation must preserve audit continuity and prove authorization by the old and new keys under a defined transition.
- Database encryption does not protect against a compromised application, malicious administrator, leaked plaintext, or compromised KMS; document these residual risks and use independent audit anchors.

## Consensus state and atomicity requirements

The following must become one deterministic state transition before production activation:

1. finalized committee snapshot and randomness proof;
2. proposal/vote/finality evidence;
3. validator duty accounting and missed-duty counters;
4. equivocation/censorship/other evidence registry and replay protection;
5. stake lock, unbonding, jail, slash, appeal, and reversal state;
6. reward budget authorization, reward nonce, and payout;
7. fee allocation, reserve accounting, and burn;
8. policy version and activation height.

If any required proof, nonce, balance, policy version, or state-root update is missing, reject the entire transition. No partial payout, partial slash, or out-of-band database mutation is acceptable.

## Minimum adversarial acceptance matrix

| Scenario | Required result |
|---|---|
| 4/8 equal-weight validators sign a conflicting block | No finalization |
| 5/8 equal-weight validators sign a block | No finalization under current >2/3 rule |
| 6/8 equal-weight validators sign | Quorum arithmetic passes; safety depends on the assumed honest set |
| One operator registers 20 keys with one verified group identity | Count once for operator-level diversity/caps; reject duplicate identities where policy requires |
| One operator creates 20 different self-asserted identity hashes | Do not treat as 20 independent operators; UNKNOWN until attested |
| Two conflicting votes from one validator at same height/round/step | Deterministic equivocation evidence; duplicate replay rejected |
| Old database backup restores a lower signing counter | Signing denied by independent monotonic anchor |
| Selected signer withholds after intent quorum | No signature release without required result quorum; no quorum downgrade |
| Randomness participant withholds reveal | Output remains unbiased or round safely aborts; no selectable fallback |
| Validator censors an eligible transaction | Penalty only if deterministic inclusion proof is complete |
| Network partition prevents quorum | Finalization halts safely |
| Appeal succeeds after a slash decision | Append reversal; preserve original evidence and audit trail |
| Reward claim is replayed | Reject by consensus-bound reward nonce and atomic state transition |
| Group attestation expires during epoch | Apply explicit snapshot/expiry rule; no silent mid-round reassignment |

## Release gates (must all pass)

- Operation-specific Witness v2 is integrated into the actual validator signing path; legacy signing is disabled by default and cannot bypass the v2 gate.
- Signing lock and idempotency are enforced at the key boundary with an independent rollback-resistant monotonic anchor.
- Committee randomness and membership proofs are consensus-verifiable and resistant to grinding/withholding under the specified threat model.
- Operator identity/group attestations are verified by consensus; self-asserted hashes receive no independence credit.
- All slashing, appeal, reward, reserve, burn, and registry updates are atomic and committed to the state root.
- Fault-injection tests cover Byzantine coalitions, equivocation, replay, key rotation, backup rollback, stale snapshots, partitions, censorship, withheld reveals, CAS races, and partial failures.
- Exact-head CI passes; independent security review and testnet soak evidence are published.
- No Mainnet activation until governance approves the policy version, thresholds, stake rules, and economic budget.

## Current known gaps (do not mark complete)

- ValidatorSignerJournal still uses the legacy single-Witness advance/updateDigest path rather than end-to-end operation-specific Witness v2.
- The independent Witness quorum coordinator and preflight/receipt modules are not yet wired end-to-end into signOne().
- The operation store still needs an independently operated rollback-resistant monotonic anchor; local files and restorable database backups are insufficient.
- The current proposer selection is predictable SHA-256 over public height/round, not VRF.
- Operator group identity and Sybil resistance are not established by self-asserted commitments.
- The economic simulator is reference-only and not connected to consensus.
- Reputation, stake, slashing, appeal, and rewards are not yet one atomic production state transition.

## Implementation sequence

1. Add canonical evidence schemas and pure deterministic verifier tests (no state mutation).
2. Add finalized committee snapshot and randomness transcript validation.
3. Add duplicate-operator and operator-cap enforcement only after verified attestations exist.
4. Add objective equivocation evidence and append-only registry transitions.
5. Integrate operation-specific Witness v2 with key-boundary monotonic fencing and signed result quorum.
6. Add atomic consensus transitions for stake, jail, slash, appeal, reward nonce, reserve, and burn.
7. Add adversarial integration/fault-injection tests and exact-head CI.
8. Only then propose a versioned testnet activation; Mainnet remains disabled pending independent review.
