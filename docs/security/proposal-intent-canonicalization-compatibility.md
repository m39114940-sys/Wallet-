# Proposal Intent Canonicalization and Compatibility Assessment

**Status:** design-only assessment; no wire-format or runtime change  
**Reviewed baseline:** `main` at `01ef71a36001275e879b660eb71e324ea99424f0`  
**Stack position:** follows the proposal-journal storage/migration contract  
**Security objective:** define what an exact durable proposal retry must preserve without silently changing the existing consensus signing protocol.

## 1. Executive finding

The current proposal signature is not a signature over the complete proposal object. `proposalMessage()` signs the domain string `SNN-PROPOSAL-v1` together with chain ID, height, round, polka round, and block hash. The block hash commits to the block fields selected by `blockHashOf()`; the polka certificate is carried separately in the proposal and verified by consensus validation.

This distinction matters for durable anti-equivocation. A journal must preserve the exact proposal request that was reserved, including its block and polka certificate, even though the current Ed25519 proposal signature does not directly encode every certificate byte. A different certificate for the same block and polka round must not be treated as a byte-identical retry by the local signer-intent layer.

Do not change `proposalMessage()`, the proposal wire shape, or signature domain as part of this storage work. Such a change would affect consensus compatibility and requires a separately versioned protocol decision, migration plan, cross-version tests, and explicit activation policy.

## 2. Existing canonicalization and commitment boundaries

### 2.1 Proposal signing message

The current helper constructs:

`SNN-PROPOSAL-v1|chainId|height|round|polkaRound|blockHash`

The signature therefore binds the chain/network domain, height, round, polka round, and block hash. It does not include the serialized polka certificate.

### 2.2 Block hash

`blockHashOf()` hashes canonical JSON containing height, timestamp, previous hash, Merkle root, evidence root, and optional work, state root, and EVM transaction entries.

The block builder normalizes SNN transactions before deriving the Merkle root, sorts normalized evidence before deriving the evidence root, and copies EVM transaction entries into the block before hashing. The block hash does not include the proposal certificate; that certificate is validated separately by the commit path.

### 2.3 Generic canonical JSON

`canonicalJson()` recursively sorts object keys and preserves array order. It is a useful existing deterministic helper, but it is a generic JSON routine, not by itself a complete versioned protocol schema. Before using it for a durable request ID, a strict schema must define permitted value types, required and optional fields, integer bounds, string encoding, array ordering, duplicate/unknown field policy, and rejection of unsupported JavaScript values.

No assumption should be made that two runtimes serialize arbitrary JavaScript objects identically merely because object keys are sorted.

## 3. Separate the two commitments

The design must distinguish:

1. **Consensus signing message:** the exact existing bytes returned by `proposalMessage()`, unchanged for compatibility.
2. **Durable proposal-intent request:** a versioned, canonical representation of the complete local signing operation, including:
   - chain ID and network/protocol domain;
   - validator identity and key epoch when activated;
   - height, round, operation, and cryptographic suite;
   - exact consensus signing-message bytes;
   - block hash plus canonical block content (or an immutable content reference whose bytes are independently hash-verified);
   - polka round and the complete canonical polka certificate, including signer identities and signatures;
   - a deterministic request identifier derived from the complete request representation.

The request identifier is for idempotency and conflict detection at the signer/journal boundary. It must not be confused with the consensus proposal signature or presented as a new consensus commitment.

## 4. Retry and conflict rules

- Exact retry means byte-identical canonical request representation and identical request ID.
- Same block hash with a different polka certificate is not an exact retry.
- Same block hash with a different timestamp or other block content is not an exact retry; the block hash should also differ when a committed block field changes.
- A changed chain ID, validator, key epoch, height, round, suite, or signing-message byte sequence is a different slot or conflicting request according to the slot schema.
- An unresolved reservation or unknown signer outcome blocks any different request in the same proposal slot.
- The journal must retain the complete original request or a durable immutable reference to it; recomputing a replacement from current mempool, clock, or volatile state is forbidden.

## 5. Canonical schema requirements (format not selected)

Before implementation, a separate reviewed specification must define:

- an explicit schema/version and domain separator for the durable request;
- exact field order and encoding rules;
- UTF-8 and string normalization policy (prefer rejecting non-canonical inputs rather than silently rewriting signed data);
- integer representation and bounds;
- optional-field presence semantics;
- array ordering for polka signers and any certificate normalization rules;
- duplicate signer, duplicate field, unknown field, and malformed-hex rejection;
- deterministic request-ID hash algorithm and exact preimage;
- cross-language golden vectors and negative vectors;
- compatibility behavior when a schema version is unknown.

This assessment intentionally does not select JSON, canonical JSON, CBOR, TLV, or another binary encoding. Selection requires measuring the existing code paths, validating cross-language support, and reviewing the protocol and migration impact.

## 6. Required tests before implementation

1. Same proposal request across repeated serialization produces identical bytes and request ID.
2. Different object-key insertion order does not change canonical output where the schema declares object ordering irrelevant.
3. Changing any slot field changes the slot identity or is rejected.
4. Changing block bytes, polka round, one certificate signer, one certificate signature, suite, or protocol version changes the request ID.
5. Duplicate/unsorted certificate entries follow one explicitly specified rule and cannot produce ambiguous encodings.
6. Unsupported values (undefined, non-finite numbers, BigInt, functions, symbols, sparse arrays, unexpected prototypes) are rejected rather than serialized ambiguously.
7. Independent Node and Java implementations produce identical golden vectors.
8. Existing `SNN-PROPOSAL-v1` signing bytes and existing Testnet/consensus fixtures remain unchanged.
9. Restart recovery reuses the stored request bytes; it never reassembles a new payload for a reserved slot.
10. A changed certificate for the same block/round is rejected as a conflicting retry at the durable intent boundary.

## 7. Safety and compatibility gates

- No change to the consensus signature message, block hash, proposal wire format, validator set, key registry, Genesis, Testnet, Mainnet, or economics.
- No runtime signer, journal, witness, quorum, or consensus integration.
- No production key operation and no migration execution.
- Do not claim post-quantum signing is active in consensus: the existing consensus path reviewed here uses Ed25519. Hybrid ML-DSA helper work remains separate until an explicitly approved, versioned validator-key and consensus integration is implemented and independently reviewed.
- The unresolved historical proposal-signing ambiguity remains a migration blocker. A new empty journal cannot prove that a legacy validator did not previously sign a proposal in a slot.

## 8. Decision required before implementation

The next implementation step must wait for review of a concrete canonical schema and its cross-language vectors. Until then, preserve the current signing bytes and treat the complete proposal request as an immutable, versioned journal object whose encoding is not yet selected.
