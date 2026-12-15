# Mining cross-replica acceptance and finality contract

Status: design/acceptance contract only. This document does not change consensus, Genesis, block validity, rewards, fees, validator permissions, or Mainnet activation.

## 1. Current implemented boundary

The current external-mining path has four distinct stages:

1. A proposer constructs a short-lived immutable job commitment over chain ID, height, parent hash, Merkle root, timestamp, target, and expiry.
2. An external miner returns a nonce. The receiver validates the proof against the job and the locally derived target.
3. The receiving proposer consumes the job in its durable, node-local replay journal. The append is fsynced before the HTTP success acknowledgement.
4. The proposer reconstructs its own candidate and submits it through the ordinary block/validator path. A miner acknowledgement is not a consensus certificate or finality proof.

The durable journal is protected by the node's exclusive storage lock and bounded to 100,000 records. Capacity or journal-integrity failures fail closed. The HTTPS transport is opt-in, uses dedicated miner TLS credentials, and has bounded request, connection, and rate limits.

## 2. Explicit non-guarantees

The node-local journal guarantees that one node does not accept the same job twice across its own restarts, assuming the journal and filesystem durability contract hold.

It does **not** guarantee:
- one global acceptance across independent proposer replicas;
- global at-most-once inclusion of a mining job or nonce;
- that an HTTP 200 response means a block was committed;
- that two proposers cannot independently accept solutions for equivalent or competing jobs;
- that a miner is a validator, proposer, signer, or member of a validator committee.

A shared filesystem, central database, or single coordinator must not be introduced as an implicit fix: each would add a new trust and availability boundary and could undermine the project's decentralization goals.

## 3. Required invariants for any future multi-replica design

A future implementation must preserve all of the following:

- **Consensus remains authoritative.** Only the existing consensus/block-commit path may declare a block final.
- **No miner authority escalation.** A miner submits proof-of-work only; it cannot submit arbitrary block contents, select consensus targets, sign, vote, stake, or change validator membership.
- **Deterministic verification.** Every receiving proposer and every validating node derives the expected target from the same chain history and independently verifies the complete proof and candidate commitment.
- **Chain and parent binding.** A job is bound to chain ID, height, parent hash, Merkle root, timestamp, and target; stale-parent work is rejected.
- **Replay safety is scoped honestly.** Local replay protection must never be described as global replay protection.
- **Partition safety over availability.** During a partition, a node may accept local work provisionally, but it must not claim global acceptance or finality without the required consensus evidence.
- **No unsafe expiry cleanup.** Expired local records may be compacted only after a proven retention rule; deleting a record merely because wall-clock time passed must not reopen a still-valid replay window after clock rollback or restart.
- **Bounded resource use.** Any replicated evidence, queue, or journal must have explicit byte, count, time, and concurrency bounds, with fail-closed behavior on exhaustion.
- **Versioned activation.** Any consensus-state or block-format change requires an explicit protocol version, migration/rollback plan, and coordinated activation; no silent Genesis mutation.

## 4. Threat and failure matrix

| Scenario | Required safe behavior | Evidence required |
|---|---|---|
| Same solution is submitted twice to one proposer concurrently | One acceptance transition only; duplicate receives conflict/in-progress response | Concurrent duplicate test |
| Same job is submitted after proposer restart | Local durable journal rejects it | Restart/replay test |
| Journal append or fsync fails | No success acknowledgement; no in-memory consume that pretends persistence succeeded | Injected append/fsync failure test |
| Journal is full or corrupt | Receiver fails closed and reports bounded operational error | Capacity and corruption tests |
| Storage lock is replaced while node is live | Stale node stops mining-journal and chain writes | Lock replacement regression tests |
| Same job reaches two independent proposers | Each local response is explicitly provisional; consensus decides whether any resulting block commits | Two-process/two-directory partition test |
| Proposers accept competing blocks at the same height | Existing consensus safety rules prevent conflicting finality; losing branch is handled by the established fork-choice/recovery path | Multi-node partition and recovery test |
| Miner retries after timeout without knowing whether first response arrived | Client treats outcome as unknown, polls/reconciles status if supported, and does not report finality | Lost-response/retry test |
| Node clock moves backwards | Expiry checks cannot silently reopen consumed work | Clock rollback/restart test |
| Attacker floods jobs or proof submissions | Rate, body, header, connection, registry, and journal limits remain enforced | Distributed load and resource-bound tests |

## 5. Candidate decentralized architecture boundary

If global replay coordination is later required, it must be carried by protocol participants rather than a privileged online service. The safe design space is limited to:

1. **Consensus-derived finality only (preferred baseline):** treat every miner response as a local provisional submission. The canonical chain and its finality rules determine which block, if any, is committed. Duplicate work may be wasted, but no separate global acceptance authority is introduced.
2. **Consensus-backed replay commitment (future protocol change):** if the protocol must enforce one globally consumed job/submission identifier, that identifier and its transition must become deterministic consensus state, validated identically by every node and committed atomically with the block. This changes state-transition semantics and requires a protocol version and explicit owner approval before implementation.
3. **No off-chain global lock:** do not use a single coordinator, hosted database, or shared writable journal as a substitute for consensus.

The first option is compatible with the current separation between miner transport and validator consensus. The second is not an implementation detail and must not be smuggled into a transport patch.

## 6. Release gates for a multi-replica mining claim

Do not claim cross-replica replay protection until all gates pass:

- Run at least two independent node processes with separate data directories and separate storage locks.
- Deliver the same job and valid solution to both nodes, including delayed and reordered messages.
- Repeat under network partition, node restart, lost HTTP response, clock rollback, and one node's journal exhaustion.
- Verify that no node reports consensus finality from local durable acceptance alone.
- Verify that every committed block passes the normal full block, proof-of-work, and validator-certificate checks.
- Verify no conflicting blocks can both become finalized under the documented consensus assumptions.
- Run deterministic replay from Genesis on every resulting chain and compare committed tips.
- Record CI artifacts and test environment; a single-process unit test is insufficient evidence.

## 7. Current readiness statement

The external mining path is implemented as an opt-in, node-managed HTTPS transport with local durable replay protection and a reference miner client. The local acknowledgement boundary is explicit. Cross-replica atomic acceptance, distributed fault-injection coverage, production deployment hardening, and independent security review remain open. Therefore this work does not establish Mainnet readiness or a global at-most-once guarantee.
