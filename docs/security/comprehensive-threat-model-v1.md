# SmartNode comprehensive threat model and security work plan

Status: **security assessment and implementation plan; not a security certification**.
Scope: current SmartNode Testnet code and the proposed future peer-to-peer validator/miner network.
Baseline reviewed: `main` at `f160421713601ad0429036f2d7f97f66392d66e2` (2026-12-15).
No Mainnet activation, issuance, reward, Genesis, or consensus-rule change is authorized by this document.

## 1. Security principles and evidence labels

Every control is classified as one of:

- **Implemented (source evidence):** code exists in the reviewed baseline.
- **Partially implemented:** a local or narrow control exists, but does not cover the distributed threat.
- **Unverified:** code exists, but deployment behavior or adversarial load has not been demonstrated.
- **Missing / blocked:** no complete control is evidenced in this baseline.
- **External dependency:** the node cannot solve the threat alone (for example, upstream volumetric DDoS filtering).

A passing unit/CI test proves only the tested behavior. It does not prove operator independence, Internet-scale resilience, secure deployment, or absence of unknown vulnerabilities.

## 2. Current baseline facts that affect the threat model

The inspected source and security architecture document show:

- Validator peer traffic uses TLS 1.3 mutual authentication and pinned certificate fingerprints; consensus messages also carry validator signatures.
- Initial peer trust roots are operator supplied. Gossip can populate a bounded candidate set (64 candidates / 16 active peers by default), but learned addresses are not trusted or used for consensus/sync until challenge-response proves a node identity already present in the operator trust list and the configured key/fingerprint match.
- The node HTTP server has a request body ceiling of 1,000,000 bytes and a token bucket configured at 200 requests/second with a burst of 400 per remote address. The limiter has a bounded 10,000-bucket map and fails closed for new addresses when it cannot safely reclaim entries. The 3-second peer timeout is used for selected outbound peer requests; the inbound validator HTTP server did not explicitly configure request/header/keep-alive or TLS-handshake timeouts in this baseline.
- The node has a 1,000 authenticated-peer-certificate cap; automatic sync is cooled down per peer; sync responses are bounded to 200 blocks / 4 MB per page and 100,000 blocks / 64 MB per sync session.
- The separate wallet API is loopback-only by default and has tighter body, header, connection, socket-request, and timeout limits. It must be exposed through a same-host TLS reverse proxy.
- The external-miner HTTPS listener is separate from validator mTLS, accepts a narrow `jobId + nonce` payload, has a 1 KiB body limit, configurable token-bucket limits (defaults: burst 30, refill 10/s, 10,000 buckets), and a configurable connection cap (default 1,000).
- Mining jobs have short expiry (maximum 60 seconds), bind chain/height/parent/merkle/timestamp/target, and are verified locally. Accepted submissions are durably recorded in a node-local journal under the node storage lock. This is **not** a cross-replica atomic replay barrier.
- Consensus bounds future-round messages (100 rounds), retransmits bounded recent messages, checks signatures before state changes, and requires more than two-thirds validator weight for commit. It can halt when too much validator weight is silent.
- PeerGuard can temporarily ban a pinned certificate fingerprint after repeated classified invalid messages. A new certificate/identity can evade a fingerprint-only ban.
- The proposer schedule remains predictable; VRF is not integrated into consensus.
- Witness v2 components exist, but the production signer journal/CLI is not yet fully integrated with mandatory end-to-end four-authority INTENT/RESULT authorization and independent rollback-resistant checkpointing. Production signing remains fail-closed rather than treating the reference components as complete.
- There is no evidence of Internet-scale DDoS testing, real multi-operator deployment validation, HSM deployment, independent audit, or a cross-replica mining deduplication service.

These facts are not interchangeable: a body limit does not stop a bandwidth flood; TLS authentication does not prevent an authenticated peer from exhausting CPU; a local replay journal does not coordinate two independent proposers.

## 3. Threat catalogue and focused technical responses

### A. Network availability and resource exhaustion

| Attack | Main failure mode | Current status | Required technical response and proof |
|---|---|---|---|
| Volumetric L3/L4 DDoS (UDP/TCP floods, reflection/amplification, link saturation) | Internet link or upstream router saturates before the node receives packets | **External dependency / unverified** | Publish no promise that application code absorbs this. For public validator/miner gateways, document provider-side DDoS scrubbing, source-address validation/uRPF, ACL/Flowspec/RTBH escalation, upstream rate limits, and geographically diverse/Anycast ingress where available. Test failover with the provider. Home/mobile nodes may disconnect; consensus must tolerate a bounded fraction offline. |
| TCP SYN/connection exhaustion | File descriptors, accept queue, TLS handshakes, memory | **Partial** | Explicitly set and test server `headersTimeout`, `requestTimeout`, `keepAliveTimeout`, `maxHeadersCount`, `maxConnections`, socket idle timeout, and TLS handshake timeout on the peer server and miner server. Add bounded concurrent-handshake accounting and early close. Load-test slowloris, half-open, reconnect storms, and TLS handshake floods. |
| TLS CPU exhaustion | Expensive handshakes consume CPU before application rate limiter | **Partial** | Enforce connection/handshake concurrency and per-source backoff before expensive application work; reuse secure sessions only where pinning semantics remain correct; measure CPU per handshake. Never weaken certificate validation to improve throughput. |
| HTTP slow body / chunked-body abuse | Occupies sockets while sending a legal-sized body slowly | **Partial** | Enforce total request deadline, body-read deadline, minimum data rate or bounded idle timeout, declared and actual byte ceilings, and abort on client disconnect. Test missing Content-Length, chunked bodies, slow byte drips, oversized chunked body, and disconnect mid-parse. |
| Header/parser abuse | Excessive headers, duplicate/conflicting framing, malformed request targets, parser edge cases | **Partial** | Explicit header count/bytes/time limits; reject ambiguous framing and invalid encodings; test request smuggling cases at the reverse-proxy boundary as well as Node HTTP. Maintain parser fuzz corpus. |
| Application-layer request flood | Valid requests consume JSON parsing, signature checks, disk writes, or state scans | **Partial** | Method-specific cost budgets, per-peer and global concurrency semaphores, bounded queues, cheap schema/auth checks before expensive crypto/state work, bounded responses, and backpressure. Do not use a single uniform request quota for all methods. |
| Source-IP rotation / botnet | Per-IP token buckets are bypassed by many source addresses | **Partial** | Combine per-IP, authenticated node identity, method, and global resource budgets. Keep all maps/queues bounded. Avoid trusting forwarded IP headers unless a specifically configured trusted proxy strips and sets them. Use fair scheduling and admission pressure. |
| Limiter-state exhaustion | Attackers fill limiter maps with unique source addresses | **Partial** | Preserve hard map caps and fail-closed behavior; add adversarial tests for full maps, all-live entries, clock rollback, LRU churn, and recovery. Avoid unbounded per-IP/per-key maps elsewhere. |
| Response amplification | Small request causes huge response or many outbound peer requests | **Missing / unverified** | Per-method response byte ceilings, pagination caps, amplification ratio budgets, outbound fan-out limits, and authenticated access for expensive methods. Test maximum output and reflection patterns. |
| Queue / event-loop starvation | Slow tasks or bursts delay consensus timers and network service | **Missing / unverified** | Separate bounded work queues and concurrency pools for consensus, sync, wallet RPC, and mining. Reserve event-loop and CPU budget for consensus; reject overload instead of accumulating work. Measure p95/p99 event-loop delay and commit latency during mixed load. |
| Disk exhaustion | Logs, blocks, mining journal, peer data or logs fill disk | **Partial** | Per-store quotas, rotation/retention, preflight free-space checks, bounded audit logs, safe pruning/snapshot design, and fail-stop before partial writes. Test disk-full, inode exhaustion, fsync failure, restart, and recovery. |
| Memory exhaustion | Large sync payloads, mempool, peer maps, RPC batches or state growth | **Partial** | Bound bytes and item counts for every collection, not only request bodies. Apply backpressure and memory high-water marks; reject sync before allocating full untrusted structures. Test maximum-size payloads and sustained churn. |

### B. Peer-to-peer topology, identity and isolation

| Attack | Main failure mode | Current status | Required technical response and proof |
|---|---|---|---|
| Sybil identities | One operator creates many node identities and appears to be many peers/validators | **Missing for permissionless admission** | Separate transport identity, validator stake identity, and real operator-independence evidence. Limit influence by consensus weight/stake and verified operator-group constraints; do not treat distinct keys, IPs, or self-asserted group hashes as independent operators. Test many identities from one host/operator. |
| Eclipse / peer isolation | Victim sees only attacker-controlled peers and receives a censored or stale view | **Partial** (static configured peers) | Define diverse independent peer sources, outbound peer diversity across operators/networks/ASNs/regions, bounded inbound/outbound ratios, peer rotation with hysteresis, authenticated address provenance, and anti-poisoning rules. No single seed service may become a trust root. Test eclipse attempts, address-table poisoning, partition and recovery. |
| Peer-table poisoning | Malicious advertisements replace honest peer candidates | **Reduced** (no peer auto-add from request headers) | Preserve explicit trust boundaries. If peer discovery is added, require signed, expiring, provenance-tagged advertisements and independent corroboration; cap candidates per source/operator/network prefix. Test poisoned and replayed advertisements. |
| Connection churn / reconnect storm | Handshake and peer-selection work overwhelms node | **Unverified** | Backoff with jitter, per-identity and global dial budgets, connection caps, bounded retry queues, and stable peer scoring that cannot be cheaply manipulated. Test thousands of simultaneous disconnect/reconnect events. |
| Malicious but authenticated peer | Validly authenticated validator/peer sends expensive, stale, conflicting or useless data | **Partial** | Apply method-level quotas after authentication, verify signatures before state mutation, bound parsing and crypto concurrency, classify faults, and avoid banning solely on one transient network error. Test authenticated adversary under load. |
| Certificate churn to evade bans | Attacker rotates TLS certificates to reset fingerprint-based PeerGuard | **Known gap** | Bind penalties to stable, consensus-registered node/validator identity where authenticated; retain fingerprint as an additional transport key. Define certificate rotation and revocation epochs. Test same identity/new certificate and new identity/same operator. |
| DNS/BGP/route manipulation | Traffic redirected, blackholed, or intercepted | **External / partial** | Keep end-to-end TLS pinning and message signatures; operators use multiple network paths, independent DNS resolvers, route monitoring, and provider escalation. Never rely on DNS or IP address as peer identity. Test stale DNS and route failover operationally. |

### C. Consensus, finality and validator collusion

| Attack | Main failure mode | Current status | Required technical response and proof |
|---|---|---|---|
| Validator equivocation / double-sign | Conflicting votes threaten safety | **Implemented local controls; broader review required** | Preserve durable anti-equivocation safety journal, signed vote evidence, lock/polka rules and >2/3 commit threshold. Fault-inject crashes around every durable vote write; test conflicting signed votes and restart. |
| Validator outage / quorum withholding | Too much weight is offline or refuses to vote | **Fail-safe halt** | Preserve safety-over-liveness; add observable quorum-health metrics, operator alerting and recovery playbooks. Never lower quorum automatically. Test 1/3, >1/3 and >2/3 weight offline, including correlated ISP/provider outages. |
| Predictable proposer targeting | Attacker targets the known next proposer to stall rounds | **Known gap** | Integrate a publicly verifiable, bias-resistant randomness beacon only after DKG, share verification, epoch snapshot binding, anti-grinding, withholding and recovery gates are proven. VRF helper alone is not sufficient. Test proposer grinding, beacon withholding, stale snapshots, and partitions. |
| Censorship / selective transaction inclusion | Proposer or validator coalition excludes chosen transfers | **Missing policy / unverified** | Deterministic transaction ordering, bounded inclusion delay policy, censorship evidence, alternative proposer rotation, and user-visible inclusion monitoring. Do not add a privileged central transaction relay. Test sustained censorship by one proposer and colluding minority. |
| Long-range / stale-history attack | Old validator keys or stale snapshots produce an alternative history | **Partial** | Chain identity, committed-prefix protection, validator-set transition proofs, checkpoint finality and explicit weak-subjectivity/recovery rules. Test old backups, stale validator sets, and sync from malicious history. |
| Conflicting partition histories | Network partitions attempt incompatible commits | **Consensus safety rule exists; network fault coverage incomplete** | Preserve >2/3 quorum and committed-prefix rule. Add multi-node partition/heal tests with delayed, reordered and duplicated messages; no local longest-chain override may rewrite committed history. |
| Stake/weight concentration | Small number of operators control quorum despite many node IDs | **Partial / economic design unresolved** | Define weight caps, minimum independent operator count, operator-group evidence, stake concentration monitoring, and transparent admission/slashing rules. A key count is not a decentralization metric. Stress-test colluding groups and stake transfers at epoch boundaries. |
| Bribery / cartel coordination | Validators coordinate to censor, halt, or equivocate | **No complete prevention possible in code alone** | Minimize single-operator concentration, rotate committees only with verifiable randomness, make evidence auditable, define slashing only for cryptographically provable faults, and design recovery without quorum downgrade. Simulate 1/3, 2/3 and fixed/community authority collusion. |
| Clock manipulation | Fast/slow clocks cause proposal rejection, round churn or liveness loss | **Partial** | Preserve strict timestamp rules but test clock skew, rollback, leap and NTP failure across nodes. Use monotonic timers for local deadlines; wall-clock timestamps must not become an unbounded consensus oracle. |
| Consensus message flood | Votes/proposals flood queues and signature verification | **Partial** | Per-validator/per-height/per-round deduplication, bounded message queues and outboxes, signature verification before sync requests, cheap structural validation first, and consensus-priority scheduling. Fuzz duplicates, future rounds, oversized messages and many invalid signatures. |

### D. Signer, key custody and Witness authorities

| Attack | Main failure mode | Current status | Required technical response and proof |
|---|---|---|---|
| Validator private-key theft | Attacker signs as validator | **Partial** (encrypted keyfiles; no HSM/OS keystore) | Hardware-backed or OS-backed key custody, least-privilege signer process, memory exposure minimization, key rotation/revocation and offline recovery. Test permission boundaries and compromised node process assumptions. |
| Signer API replay / confused deputy | Attacker reuses a valid request or changes its meaning | **Partial / integration blocked** | One stable operation ID and digest bound to chain, validator, height, round, message, signer instance and fence epoch. Require provider-enforced idempotency and operation status reconciliation. |
| Witness quorum collusion | Three authorities authorize an invalid or unauthorized signing operation | **Architecture components exist; production integration incomplete** | Mandatory 3-of-4 INTENT and RESULT with required community seat; independently operated authorities; exact identity/key/set-version binding; reject conflicting fourth receipt. Integrate all of it into the production signer path before enabling signatures. |
| Witness checkpoint rollback | Restore old database/backup to make stale operations appear unused | **Known critical gap** | External rollback-resistant monotonic anchor or separately administered append-only service; atomic CAS over identity-bound high-water records. A normal file or PostgreSQL backup is not an anti-rollback root. Test restore of old backups and split-brain CAS. |
| Unknown key invocation outcome | Key may have signed but acknowledgement was lost; retry could double-sign | **Partial** | Keep outcome UNKNOWN until exact operation status is reconciled. Never mint a new operation ID or invoke again on ambiguous state. Provider must enforce idempotency/fencing. Fault-inject response loss after signing and after durable commit. |
| Cached signature bypasses RESULT | Previously stored signature is returned without fresh durable result authorization | **Addressed in isolated v2 gate; signer integration still blocked** | Every cache hit/restart must verify saved INTENT and durable RESULT checkpoint before returning signature bytes. Ensure production journal cannot take the legacy shortcut. |
| Authority compromise / shared operator | Four keys appear independent but are controlled by one organization or cloud account | **Unverified operationally** | Separate legal/operator control, credentials, cloud accounts, networks, DBs, backups, incident response and key ceremonies. Publish evidence and audit it; code cannot prove real-world independence. |

### E. Mining and proof-of-work

| Attack | Main failure mode | Current status | Required technical response and proof |
|---|---|---|---|
| Mining job replay / duplicate solution | Same job or nonce accepted more than once | **Local durable barrier implemented** | Preserve expiry and immutable job commitments; add cross-replica atomic consumption tied to consensus or a quorum-certified dedup record. If unavailable, fail closed. Test two proposer nodes accepting same job under partition/race/restart. |
| Stale job / stale parent submission | Work for old chain tip is accepted | **Local checks implemented** | Re-check current tip, height, parent, target and expiry at acceptance and immediately before block proposal. Test tip changes between verification and durable consume. |
| Mining endpoint DDoS | Miner traffic starves node/consensus | **Partial** | Separate listener and quotas already exist; add independent CPU/connection/queue budgets and ensure mining cannot consume consensus reserve. Test mining flood while consensus must finalize. |
| Invalid-solution CPU flood | Many invalid nonces consume hashing/verification resources | **Partial** | Bound validation cost, request frequency, active jobs and in-flight submissions; cheap job-ID/expiry checks before expensive proof verification. Benchmark worst-case invalid submissions. |
| Hashpower centralization / 51% attack | Attacker dominates PoW and can reorganize unfinalized work | **Protocol risk / hybrid rules not a complete mitigation** | Define and test exact PoW/PoS security assumptions, retargeting, finality interaction, validator/PoW independence and attack economics. Do not claim hybrid consensus is safer without quantitative analysis and adversarial simulations. |
| Selfish mining / block withholding | Miners hide work or selectively reveal solutions | **Missing analysis** | Model reward and fork-choice incentives, stale-work cost, proposer/miner separation and withholding strategies. Add simulator and economic review before rewards are enabled. |
| Difficulty manipulation / timestamp gaming | Work target becomes too easy/hard or miners exploit retarget windows | **Known protocol limitation** | Implement a deterministic bounded retarget algorithm with timestamp clamps, median-time rules and test vectors; test timestamp manipulation and hashpower swings. No Mainnet PoW without it. |
| Miner identity / reward Sybil | One miner creates many IDs to bypass quotas or claim rewards | **No reward system activated** | Reward only consensus-verified work and define identity-neutral quotas that do not grant extra rewards; avoid IP-based identity as a reward primitive. Test multi-identity farms. |

### F. Ledger, transactions, EVM and economic abuse

| Attack | Main failure mode | Current status | Required technical response and proof |
|---|---|---|---|
| Transaction replay / cross-chain replay | Signed transfer reused on another chain or nonce | **Addressed in current signed transaction domain** | Preserve chain/genesis binding and nonce checks; test old-format migration, alternate Genesis and duplicate submissions. |
| Mempool spam / nonce flooding | Memory and CPU consumed by pending transactions | **Partial** | Per-sender pending limits, global count/byte caps, fee-aware admission, replacement policy, expiry/eviction and bounded signature-check queue. Test one sender, many senders, and many invalid signatures. |
| State-growth attack | Cheap transactions create unbounded account/storage/state growth | **Critical before contract support / partial now** | Define state rent/pruning or bounded state growth, per-block state-diff limits, account creation costs and archival/snapshot strategy. Measure long-term state growth. |
| Gas griefing / execution bomb | Contract execution consumes excessive CPU/memory | **Current EVM scope is narrow; no general contract execution evidenced** | Before enabling contract execution, enforce deterministic gas metering for every opcode/precompile, memory/call-depth/refund bounds, state access costs and block gas limit. Differential test against pinned Shanghai reference clients and fuzz invalid bytecode. |
| Reentrancy / contract bugs | Contract logic allows unauthorized asset movement | **Not currently applicable to supported plain-transfer-only RPC scope; future blocker** | Do not market general smart-contract support until full EVM execution and audits exist. Add state-transition invariants, differential tests, fuzzing and reentrancy test suite when contracts are introduced. |
| Fee / reward insolvency | Validators earn more than fees/issuance or treasury is drained | **Economics not finalized/activated** | Formal supply conservation, per-block issuance cap, fee accounting, rounding/remainder rules, treasury authorization, burn accounting and invariant tests. No reward activation before economic simulation and owner approval. |
| Tiny-value / fee-dust abuse | Many tiny transfers cost more to validate than fees collected | **Economic policy incomplete** | Minimum economic fee or proportional compute pricing, block inclusion cost budgets, dust policy and fee-market simulation. Never let fixed reward per tx exceed collectible value without explicit funded subsidy. |

### G. Wallet, API, deployment and supply chain

| Attack | Main failure mode | Current status | Required technical response and proof |
|---|---|---|---|
| Public wallet API abuse | RPC scans or transaction submissions exhaust node | **Partial** | Keep loopback binding and TLS reverse proxy boundary; per-method quotas, response caps, auth/abuse policy at proxy, no consensus routes exposed. Test proxy bypass and direct remote binding. |
| Reverse-proxy misconfiguration | Wallet API accidentally exposed over plain HTTP or trusts spoofed headers | **Unverified deployment** | Ship hardened proxy config, strict upstream binding, trusted-proxy allowlist, forwarded-header stripping, TLS/HSTS and deployment tests. Verify real deployment, not just example config. |
| DNS/website phishing / wallet malware | Users sign malicious transfers | **User endpoint risk** | Transaction preview must show chain, recipient, amount, fee and nonce from trusted local logic; secure origin/CSP; hardware wallet or offline signing for high-value use. Do not claim browser UI protects a compromised device. |
| Genesis/config substitution | Node joins attacker-controlled chain or trusts attacker validator keys | **Partial** | Pin chain ID and Genesis hash out-of-band, verify roster signatures and versioned config; warn on unexpected Genesis changes. Test malicious config, duplicate JSON keys, key rotation and wrong chain. |
| Dependency/supply-chain compromise | Malicious package or build artifact compromises node | **Partial** | Lockfile and pinned dependencies, reproducible builds, provenance/signatures, SBOM, dependency scanning, minimal runtime dependencies and release attestations. Review dependency updates and test compromised package scenarios. |
| CI/CD or maintainer account compromise | Malicious code merges/releases | **Unverified branch protection** | Enforce PR-only protected main, required exact-head CI, independent review, signed commits/tags, least-privilege tokens, environment protection and secret scanning. Repository API access has not established that branch protection is enabled. |
| Backup/restore tampering | Restore stale or edited state and bypass safety records | **Partial** | Authenticated backups, versioned manifests, anti-rollback anchors, restore drills, independent backup administration and safe startup verification. Test rollback of chain, signer and Witness stores separately. |
| Insider / operator abuse | Authorized operator changes peers, keys, binaries or deployment | **Operational gap** | Separation of duties, dual control for Genesis/key ceremonies, immutable audit logs, reproducible deployment manifests, peer/validator roster transparency and incident response. |
| Privacy / metadata correlation | Peer IPs, transaction timing and miner behavior reveal users | **Not fully assessed** | Minimize logs, avoid unnecessary address/IP retention, document public metadata, consider optional relay/privacy transport without making it a trust dependency. Test log redaction and data retention. |

## 4. Cross-cutting implementation requirements

These requirements apply to every new listener, RPC method, peer message, miner endpoint and signer transition:

1. **Bound every dimension:** bytes, items, CPU work, concurrent tasks, queue depth, response bytes, lifetime, retries, map cardinality and disk growth.
2. **Authenticate before expensive work**, but do not mistake authentication for authorization or safety.
3. **Use method-specific costs:** a status query and a signature-verification or full sync request must not share the same quota.
4. **Keep consensus resources reserved:** wallet, sync, and mining traffic must never starve vote/proposal processing or durable safety writes.
5. **Fail closed on uncertain safety state:** unknown signer result, failed durable write, conflicting quorum evidence, full replay barrier or missing checkpoint must not silently fall back.
6. **Preserve decentralization:** no central website, hosted seed, single database or project-operated gateway becomes a mandatory trust root. Optional public gateways may use upstream DDoS services, while the protocol remains peer-to-peer.
7. **Make peer diversity measurable:** operator, network/ASN, region, cloud/provider, and identity diversity; do not equate different IPs or keys with independent control.
8. **Make all limits configurable only within validated safe ranges**, with conservative defaults and telemetry for rejections/queue saturation.
9. **Never log secrets:** no private keys, passphrases, full signed payloads containing private user data, or raw authentication credentials.
10. **Version security-sensitive protocol changes** and define migration/rollback behavior before deployment.

## 5. Required adversarial test programme

Create deterministic tests and repeatable stress/fault harnesses for:

- HTTP/TLS: SYN/connection churn, TLS handshake concurrency, slowloris, oversized and chunked bodies, malformed framing, header floods, client disconnects, source-IP rotation, limiter-map saturation.
- RPC: maximum batches, invalid expensive requests, response amplification, queue saturation, transaction spam, concurrent duplicate submissions.
- P2P: eclipse, poisoned peer advertisements, malicious authenticated peers, churn, delayed/reordered/duplicated messages, asymmetric partitions, reconnect storms.
- Consensus: future-round floods, conflicting votes, proposer outage, 1/3 and >1/3 offline, >2/3 collusion, clock skew, restart at every durable transition.
- Witness/signer: 3-of-4 and conflicting fourth, community-seat omission, stale sequence, same-sequence/different-digest, identity/key/set rotation, CAS race, lost acknowledgement, old-backup restore, unknown provider outcome, cached signature recovery.
- Mining: duplicate job across two nodes, stale parent, expired job, invalid nonce flood, journal full, disk full, restart after append/fsync, network partition during acceptance, miner flood during consensus.
- Storage: disk full, inode exhaustion, fsync error, partial write, corrupted journal, stale snapshot, backup restore, memory pressure and process termination.
- Operations: provider DDoS escalation, endpoint failover, certificate rotation, key revocation, restore drill, compromised operator credentials, CI token compromise tabletop.

Every test must record: attack setup, expected invariant, observable metric, pass/fail criteria, and whether it is unit, integration, multi-process, Internet-scale, or operational evidence. A local simulation must never be labelled an Internet-scale DDoS test.

## 6. Priority order and release gates

### P0 — prevent catastrophic safety/key compromise
- Complete mandatory Witness v2 integration in the production signer, including cache-hit RESULT authorization.
- Add independently administered rollback-resistant high-water checkpointing and provider-side idempotency/fencing.
- Keep production signing disabled/fail-closed until all gates pass.
- Preserve committed-prefix and durable anti-equivocation invariants.

### P1 — protect node availability and consensus liveness
- Add bounded connection/handshake/body deadlines and global concurrency budgets to peer and miner servers.
- Separate consensus, sync, wallet RPC and mining resource pools/queues.
- Add response-size/amplification limits and complete per-method budgets.
- Add multi-node partition, churn and mixed-load stress tests.
- Document provider-side L3/L4 DDoS controls for publicly reachable operators.

### P2 — prevent isolation and mining replay
- Design decentralized peer discovery with diversity and anti-eclipse rules before enabling discovery.
- Bind peer bans to stable registered identity and certificate epochs.
- Resolve cross-replica mining job consumption without inventing a centralized trust database.
- Test duplicate job acceptance across independent proposer processes.

### P3 — economic, PoW and future EVM hardening
- Complete deterministic difficulty adjustment and hybrid consensus security analysis.
- Finalize state-growth, mempool and fee economics.
- Keep general smart-contract execution disabled until full gas/resource semantics and audits exist.

### Release gates (all mandatory before Mainnet)
- Independent security review and remediation of all critical/high findings.
- Exact-head CI and adversarial regression suite green.
- Multi-process and multi-operator deployment evidence.
- Verified branch protection and release provenance.
- HSM/OS-backed key custody or an explicitly accepted equivalent threat model.
- Witness anti-rollback anchor and end-to-end signer integration proven.
- PoW/PoS and economic parameters reviewed, simulated and approved.
- DDoS upstream runbooks and tested provider escalation for public infrastructure.
- No unresolved critical/high severity issue; no hidden legacy fallback.

## 7. Immediate next implementation cards

1. **Peer/miner server resource-bound audit:** inspect actual server options and ensure connection, header, request, body, TLS-handshake and concurrent-work limits are explicit and tested. Do not change consensus behavior.
2. **Consensus resource isolation:** establish bounded priority queues and prevent sync/mining/RPC work from starving consensus.
3. **Cross-replica mining replay:** design and test a decentralized atomic job-consumption proof; fail closed until it exists.
4. **P2P eclipse resistance design:** peer diversity and discovery threat model before implementation.
5. **Signer/Witness v2 production integration:** continue as a separate critical workstream; no bypass or merge without exact-head review.
6. **Operational DDoS and deployment evidence:** provider controls, branch protection, HSM, backups and multi-operator independence.

This plan is intentionally conservative: it records what is present, what remains partial, and what cannot be solved by node code alone. It is not a declaration that the network is secure.
