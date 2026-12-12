# Witness consensus protocol evaluation

**Status:** engineering evaluation; no protocol is approved or implemented by this document.
**Decision scope:** replication and ordering of the external signer-witness state machine only.
**Out of scope:** SmartNode chain consensus, validator membership, Genesis, token economics, EVM, PQC activation, and Mainnet activation.

## Executive recommendation

Carry **CometBFT as the preferred candidate for a four-operator Byzantine-fault-tolerant witness cluster** into a small isolated prototype. Do not approve it for production yet.

Do not use Raft as a substitute when the threat model includes a malicious or compromised witness operator. Raft is a crash-fault-tolerant replicated-log protocol; it is a reasonable simpler option only if the trust model explicitly accepts that all voting members are non-Byzantine and administrative compromise is outside the safety model. That is weaker than the selected independent-operator design.

Do not implement a home-grown 3-of-4 HTTP voting scheme. Quorum signatures alone do not define proposal ordering, leader changes, view changes, equivocation handling, durable commit, state transfer, or safe membership changes.

## Candidate comparison

| Candidate | Fault model | Fit for four independent operators | Cost / complexity | Assessment |
| --- | --- | --- | --- | --- |
| CometBFT | Byzantine fault tolerant state-machine replication | Good candidate; four equal voting validators can be configured to tolerate one Byzantine validator under the protocol's assumptions and correct configuration | Adds a Go process, ABCI application adapter, validator operations, persistent state and upgrade discipline | Preferred prototype candidate |
| etcd Raft library | Crash faults; assumes members follow the protocol | Technically simple for a small replicated log, but does not meet a malicious-operator threat model | Lower protocol complexity, but application must supply transport, storage, snapshots, membership and operations | Reject for current threat model; reconsider only after an explicit trust-model change |
| Custom 3-of-4 signatures over HTTP | No complete distributed-consensus guarantee by itself | Insufficient | Looks cheap initially; high security and maintenance burden | Reject |

Sources:
- CometBFT describes itself as Byzantine-fault-tolerant state-machine replication middleware and implements the Tendermint consensus algorithm: https://github.com/CometBFT/cometbft
- CometBFT release guidance says to use releases rather than the moving main branch; its changelog documents released version lines and breaking-change policy: https://github.com/cometbft/cometbft/blob/main/CHANGELOG.md
- etcd's Raft project describes a replicated state machine/log and identifies itself as the Raft library: https://github.com/etcd-io/raft

## Proposed prototype shape

1. Four independently administered witness validators, each with its own CometBFT consensus identity and persistent data directory.
2. Equal voting power for the isolated prototype; no SmartNode stake or validator weight is reused.
3. A small deterministic ABCI application validates and stores witness commands:
   - first enrollment with a separately authorized enrollment proof;
   - monotonic owner epoch;
   - compare-and-set on expected generation and digest;
   - exact idempotent retry;
   - append-only transition receipt;
   - explicit revoke/recovery command subject to dual control.
4. The application binds every command and receipt to chainId, validator public key, signer instance, epoch, journal generation/digest, operation ID and committed application height.
5. A signer accepts a transition only after it verifies the committed result against a quorum-authenticated commit proof and a trusted validator set. A JSON response from an RPC endpoint is not sufficient.
6. Witness validator-set changes require an explicit, separately authenticated governance ceremony and a delayed transition. No automatic membership changes.
7. Witness nodes never receive SmartNode validator private keys and never participate in SmartNode block consensus.

## Critical proof obligations before production

- **Quorum and fault model:** demonstrate the exact voting-power threshold and prove that the configured four-member cluster cannot finalize conflicting states under the assumed maximum Byzantine faults.
- **Commit verification:** define how the signer independently verifies a commit proof, validator set, chain ID, application hash, and freshness without trusting one RPC server.
- **Application determinism:** identical committed commands must produce identical state roots and receipts on all four replicas.
- **Durability:** prove write-ahead log, fsync, crash recovery, snapshot integrity, and restore behavior. Restoring an older snapshot must not silently roll back accepted witness state.
- **State transfer:** a new or recovered replica must obtain and verify state from authenticated committed history, not trust an operator-supplied database dump.
- **Membership changes:** prove safe validator-set transitions; no operator may add a replacement key unilaterally.
- **Signer integration:** durable local intent must precede key use; startup must reconcile chain replay, local journal, signer history, and fresh witness commit proof before listening for signing requests.
- **Key fencing:** a witness ownership epoch does not revoke a raw private key already held by an old process. Automatic failover remains disabled unless the key boundary itself enforces fencing.
- **Operations:** test partitions, delayed messages, Byzantine equivocation, one- and two-node outages, disk full, power loss, stale backups, key rotation, and coordinated recovery.
- **Independent review:** obtain a protocol/configuration review and an application/state-machine security review before production.

## Prototype acceptance plan

Run only with disposable local/Testnet keys and no value-bearing chain.

| Scenario | Required outcome |
| --- | --- |
| Four honest nodes | All replicas commit the same ordered command sequence and application state |
| One node offline | Remaining three can make progress, if the protocol's configured quorum permits |
| Two nodes offline | No new commit; signer refuses new protected signing |
| One Byzantine node sends conflicting proposals/votes | No conflicting commits; evidence is retained |
| Network partition | At most one side can commit; no quorum reduction or local signing fallback |
| Duplicate command / lost response | Exact retry returns the same committed receipt |
| Stale generation or digest | Rejected deterministically |
| Restart from valid latest state | Same committed height/state restored |
| Restore stale snapshot | Detected and blocked from authorizing signing |
| Membership/key replacement | No new owner until explicit approved transition and old-key fencing condition is met |

The prototype is not accepted on throughput alone. Safety, deterministic replay, restore correctness, and signer-side proof verification are mandatory.

## Cost model

A four-member witness cluster is a single shared service for the network, not four servers per validator. Use small commodity hosts for the first prototype, but keep the four operators administratively independent. Measure CPU, memory, disk growth, network traffic, backup size, and operator time before selecting production sizes.

The extra Go service and operations are a real cost. It is preferable to the hidden long-term cost of an ad-hoc protocol that SmartNode would have to secure and maintain itself. HSMs are not a prerequisite for the first disposable Testnet prototype; they remain relevant if production promises unattended signer failover.

No monthly cost estimate is made without provider, region, retention, traffic, and volunteer-operator assumptions.

## Repository facts and implementation gaps

Measured from the current branch:
- node/signer-witness-service.js is a provider-neutral state-machine/service layer. Its required backend contract explicitly demands linearizable reads and durable serializable transactions.
- node/signer-witness-https.js is a TLS 1.3 mTLS transport adapter. It does not replicate state or create quorum certificates.
- The service's receipt ID is a deterministic digest, not a digital signature or independent attestation.
- node/signer-cli.js starts the remote signer service and HTTPS listener using its local signer journal. Its startup path does not instantiate or reconcile against the witness service before server.listen.
- package.json currently has JavaScript dependencies and no CometBFT integration or Go build/service definition.

Consequently, the present code must not be described as having a decentralized witness quorum or production anti-rollback protection.

## Next bounded engineering cards

1. Build an isolated four-node CometBFT prototype outside the SmartNode consensus process, with a deterministic witness ABCI state machine and disposable identities.
2. Implement independent signer-side commit-proof verification and test against malicious/stale RPC responses.
3. Design durable witness-state snapshot/restore and anti-rollback recovery.
4. Only then integrate the witness client with the signer startup gate and durable journal ordering.
5. Keep PR #185 Draft until implementation and independent review evidence exist.

## Explicitly unchanged

No changes to SmartNode consensus, Genesis, validator roster/weights/quorum, chain IDs, token distribution, fees, EVM, VRF, PQC activation, block limits, or Mainnet/Testnet activation are authorized or proposed here.
