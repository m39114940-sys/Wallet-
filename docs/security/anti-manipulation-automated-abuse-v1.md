# Anti-manipulation and automated-abuse protocol v1

Status: security specification and input-hardening reference tests. Not activated in consensus, P2P admission, mining, or production. This document does not claim that bots can be perfectly identified.

## Threat model

Assume an attacker can create many software agents, replay messages, control some peers, rent cloud machines, manipulate timing, flood endpoints, submit malformed JSON, bribe/collude with validators, and compromise one device. A bot is not inherently malicious; the security goal is to limit influence and cost, not to guess whether a participant is human.

## 1. Identity, Sybil resistance and privacy

- Separate transport node identity, validator identity, wallet identity, miner identity, and operator administration identity. Never infer validator uniqueness from an IP address, device fingerprint, phone number, or self-declared name.
- A pseudonym is a privacy label, not proof of uniqueness. Validator eligibility requires a verifiable enrollment credential with a chain/epoch-scoped nullifier so one credential cannot register repeatedly in the same scope.
- Prefer privacy-preserving credentials and public verifiability; do not deploy an unreviewed ZK construction or central identity database. Until such a scheme is independently audited, state the Sybil limit explicitly.
- Stake/lockup may raise the cost of influence but does not prove one operator per validator and can centralize access by wealth. Apply transparent per-credential and per-fault-domain influence caps only where linkage is cryptographically proven.
- Rotate epoch pseudonyms and committee membership. Avoid publishing raw keys, legal names, host addresses, or stable cross-epoch tags.

## 2. Peer admission and automated request abuse

- Treat every newly discovered peer as untrusted. Discovery, DNS, bootstrap lists, IP reputation, and successful TLS are not validator authorization.
- Use a staged admission state machine: unknown -> rate-limited handshake -> authenticated transport -> protocol capability check -> bounded probation -> eligible peer. Only independently verified credentials can grant validator/miner roles.
- Apply per-connection, per-identity, per-prefix and global token buckets. IP/prefix quotas are emergency load-shedding only, never identity or consensus evidence; IPv6 churn, NAT and proxies make them imperfect.
- Bound message bytes, nesting depth, collection lengths, decompression ratio, CPU-costly operations, concurrent handshakes, pending requests, outbound fanout and queue memory. Reject oversized or unknown protocol fields before expensive cryptography.
- Use challenge-response with short expiry, nonce binding, protocol domain, chain ID and connection binding. A challenge must not allocate large state before proof is checked.
- Optional memory-hard proof-of-work may protect anonymous, low-risk resource requests. It must be parameter-bounded, rate-adaptive only within consensus-independent limits, and never replace validator credentials, signatures or consensus votes. Do not make mobile clients solve expensive puzzles.
- Apply exponential backoff and temporary quarantine for repeated malformed messages, invalid signatures, replay, and resource exhaustion. Ensure attackers cannot reset limits by reconnecting or changing ephemeral peer IDs; aggregate limits by credential and global budgets.
- Keep admission and abuse telemetry privacy-minimal, short-lived and access-controlled. Never expose a peer's private IP or stable device fingerprint in public logs.

## 3. Consensus and vote manipulation

- Every vote must sign a canonical, length-delimited digest binding protocol version, chain ID, Genesis hash, epoch, height/round, committee purpose, group ID, operation ID, proposal digest and expiry. Reject cross-chain, cross-purpose, cross-round and stale votes.
- Enforce one vote per validator per consensus tuple using durable anti-equivocation state. Conflicting signed votes are attributable evidence; missing votes or network timeouts alone are not proof of fraud.
- Persist replay/nullifier state and monotonic high-water marks atomically. Process-local caches are not durable protection and must never be the only replay defense.
- Commit the eligible candidate-set root and enrollment/nullifier root before the randomness reveal. Verify a threshold beacon/VRF proof against a pinned epoch and domain. Reject proposer-selected seeds, last-look candidate edits, selective reveal and fallback-to-weak-randomness behavior.
- If randomness is unavailable or proofs disagree, pause committee activation safely; never silently fall back to timestamps, local RNG, block hashes controlled by one proposer, or a predictable seed.
- Use independent groups and fault domains for critical operations. A majority of selected groups is meaningful only if group membership is Sybil-resistant and groups are not controlled by the same operator/cloud/provider.
- Keep committee routing deterministic and publicly reproducible from committed inputs. Do not let a request submitter choose its validators.

## 4. Collusion, capture and group penalties

- Treat committee diversity as a measured property: independently verifiable operator/fault-domain attestations, hosting/provider diversity where possible, key separation, and epoch rotation. Do not claim geographic or operator independence from IP heuristics.
- Monitor correlated votes, synchronized behavior, repeated shared infrastructure, common funding where legally/privacy appropriate, and conflicting signatures. Correlation is a trigger for review, not proof of guilt.
- Group penalties require signed, independently verifiable evidence and a stable evidence digest. Deduplicate evidence durably, cap penalties per epoch, provide an appeal window, and protect against false accusations and evidence flooding.
- Reduce group reputation for group-level faults, but do not automatically slash every member. Individual slashing requires attributable cryptographic misconduct, deterministic rules, and an appeal process.
- Keep group reputation, personal reliability, availability, stake, credential validity and hardware attestation as separate dimensions. Do not let one score silently substitute for all trust decisions.

## 5. Compromised device and key safety

- Separate validator signing, transport, wallet, mining, Witness and administrator keys. A compromised peer must not inherit another role's authority.
- Keep signing keys non-exportable where hardware support exists; otherwise encrypt at rest, restrict file/process access, isolate signer operations, require explicit unlock, and rotate/revoke credentials after suspected compromise.
- Use least-privilege capabilities and short-lived session credentials. A phone or desktop may relay or observe without holding validator authority.
- Remote attestation is optional evidence, not a universal trust guarantee: it can be unavailable, vendor-dependent, privacy-invasive or compromised. Never make all network participation depend on one vendor attestation service.
- A single compromised device must be containable through key revocation, peer quarantine, committee rotation and threshold quorum; it must not be able to change trust roots or enroll replacement identities alone.

## 6. Mining and bot participation

- Mining is opt-in and separate from validation. Enforce device resource policy (CPU duty cycle, RAM, storage, thermal state, battery, foreground/background policy, OS permission) locally and at the mining supervisor.
- A mining client must not gain validator status, vote weight or identity uniqueness from hash rate. Reject remote job injection unless the job is authenticated, chain/epoch-bound, expiring and authorized.
- Rate-limit job requests and solution submissions per authenticated miner credential, with global queue caps and duplicate-work detection. Validate a submitted solution independently before it affects chain state.
- Do not reward arbitrary bot-created accounts or raw request volume. Any rewards must derive from canonical, verified work and deterministic consensus rules.

## 7. Required verification before activation

1. Independent review of anonymous credential/nullifier design and cryptographic implementation.
2. Verified VRF/threshold beacon integration plus candidate-set commitment and reveal lifecycle.
3. Durable anti-replay and anti-equivocation storage with crash/rollback fault injection.
4. Fuzzing of JSON/message parsers, accessor/proxy-shaped inputs, oversized payloads, duplicate fields and malformed encodings.
5. Load tests for handshake floods, reconnect storms, credential farms, queue exhaustion and expensive-signature floods.
6. Adversarial multi-node tests: one compromised node, one colluding group, Sybil majority attempt, bribed proposer, selective randomness reveal, false evidence and recovery/appeal.
7. Independent operators and fault domains; no single authority or bootstrap server may unilaterally enroll validators or rewrite trust roots.

## Current implementation boundary

The committee reference module now rejects accessor-backed records and sparse/accessor-backed arrays before reading candidate/group fields. Inputs must still be parsed from bounded JSON at the network boundary; JavaScript Proxy traps cannot be reliably identified or neutralized by ordinary object validation. Never pass attacker-created live objects or proxies across that boundary. This is input hardening only. It does not detect bots, validate enrollment credentials, verify VRF proofs, authenticate network messages, persist replay state, rate-limit P2P traffic, or integrate with consensus. All controls above remain design requirements until separately implemented and tested.
