# Versioned complete-header proof-of-work commitment (design)

Status: security design proposal only. This document does not change the active PoW algorithm, Genesis, Testnet, Mainnet, validator rules, rewards, or fees.

Tracking issue: #310.

## 1. Finding and scope

The current PoW preimage is built from chain ID, height, parent hash, SNN transaction Merkle root, timestamp, and target. The canonical block hash additionally commits to evidence root and, when present, EVM transactions and state root.

As a result, the current PoW proof is not a proof over the complete consensus-relevant block header. A valid nonce can remain valid if a field omitted from the PoW preimage changes while the PoW-bound fields remain unchanged.

Full block validation and validator certificates remain separate safeguards. This finding narrows the guarantee of PoW; it does not establish that an arbitrary mutated block can bypass consensus.

## 2. Design objective

A future versioned PoW algorithm must bind work to the exact candidate header that validators will validate and commit. Every consensus-relevant field that affects the resulting block hash or state transition must be included in the PoW commitment, except fields that are inherently post-work or would create a circular dependency.

The target remains derived locally from validated chain history. A miner must never choose or lower it.

## 3. Proposed commitment envelope

Define a canonical, versioned envelope with an explicit domain separator, for example:

`SNN-POW-HEADER-v2`

The canonical envelope should contain:

| Field | Required | Validation source |
|---|---:|---|
| chainId | yes | local chain configuration |
| powVersion | yes | explicit protocol configuration |
| height | yes | parent height + 1 |
| parentHash | yes | locally accepted parent |
| timestamp | yes | candidate rules and parent timestamp |
| merkleRoot | yes | normalized SNN transactions |
| evidenceRoot | yes | normalized, sorted evidence |
| evmCommitment | conditional | canonical EVM transaction commitment |
| stateRoot | conditional | locally derived state-root result |
| target | yes | local ancestor-derived difficulty |
| headerSchemaVersion | yes | protocol configuration |

The envelope must not include:
- final block hash (it depends on the work proof);
- nonce (it is the search variable);
- validator certificate/signatures (they are created after the block hash is known);
- transport metadata, miner identity, or local timestamps.

If future block fields influence validation, state transition, or the block hash, the protocol must either include them in this envelope or explicitly prove why they are safely excluded.

## 4. Canonicalization and hashing

- Use the repository's deterministic canonical encoding, with exact allowed keys and strict type/range validation.
- Reject unknown fields, duplicate semantic representations, non-canonical integers, and malformed optional fields.
- Domain-separate the preimage from all existing PoW and general-purpose hashes.
- Preserve the existing double-SHA-256 work construction only if the versioned algorithm specification explicitly defines it; do not infer compatibility from matching hash primitives.
- The job ID must commit to the full versioned envelope and expiry. Expiry is transport metadata and should not be confused with the consensus PoW header commitment.
- The work verifier must reconstruct the envelope from the candidate block and local chain state; it must not trust a miner-supplied envelope.

## 5. External miner protocol

A versioned external job must carry:
- protocol/work version;
- the full canonical header commitment or all fields needed to independently reconstruct it;
- locally derived target;
- short bounded expiry;
- domain-separated job ID.

A miner still returns only a nonce and job ID. It receives no authority to choose transactions, evidence, EVM state, target, validator set, votes, or signatures.

The proposer must independently rebuild the envelope from its candidate, verify the proof, and then pass the candidate through ordinary block and consensus validation.

## 6. Compatibility and activation

This is a consensus rule change. It must not be activated by silently changing `validateWork`, the existing work preimage, or the meaning of `hybrid-v1`.

Required migration sequence:

1. Select an explicit protocol/PoW version field and define how it is committed in Genesis or an already-versioned activation mechanism.
2. Keep legacy verification available for all historical blocks using the existing algorithm.
3. Define a deterministic activation height/epoch and behavior for nodes that do not understand the new version.
4. Define rollback and emergency pause behavior before activation.
5. Verify that all nodes derive identical commitments and targets across replay, sync, reorg, and restart.
6. Obtain explicit owner approval before changing any active Testnet or Mainnet configuration.

Until these decisions are approved, the proposal remains inactive.

## 7. Required tests

### Field mutation tests

For every committed field, create a valid proof and then mutate only that field. The mutated candidate must fail work verification under v2. Include:
- chain ID;
- work/schema version;
- height;
- parent hash;
- timestamp;
- SNN Merkle root;
- evidence root;
- EVM transaction commitment;
- state root;
- target mismatch and attempted target downgrade.

### System tests

- Independent nodes reconstruct byte-identical envelopes.
- Replaying a block from Genesis produces the same work commitment.
- Sync and reorg preserve version selection and target derivation.
- External miners cannot submit arbitrary header fields.
- Stale parent, stale job, wrong chain, malformed optional commitments, and unknown version all fail closed.
- Existing legacy Testnet chain history replays byte-for-byte with the legacy verifier.
- Mixed-version behavior at the activation boundary is deterministic and documented.

### Fuzzing and abuse tests

Fuzz canonical envelope parsing, optional field presence, integer boundaries, nested EVM transaction encodings, evidence ordering, and malformed transport payloads. Bound CPU, memory, and input sizes.

## 8. Explicit non-goals

This change does not:
- replace validator consensus or finality;
- grant miners validator/proposer/signing rights;
- add a central mining coordinator;
- alter validator selection, staking, rewards, fees, or token issuance;
- activate Mainnet or modify live Genesis.

## 9. Current guarantee statement

Until a complete-header PoW version is implemented, activated through an approved protocol upgrade, and independently reviewed, describe current hybrid PoW accurately: it proves work over the current PoW preimage, not over every field included in the final block hash/state transition. Do not claim complete-block PoW binding.
