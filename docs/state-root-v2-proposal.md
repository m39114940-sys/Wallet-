# State commitment V2 — design proposal (not activated)

Status: draft for review  
Tracking issue: #63  
Target: a future Testnet protocol version; **not current Testnet and not Mainnet**

## 1. Current implementation (verified on 2026-12-05)

The current `stateRootV1` commits to:

- the SNN ledger balances and nonces (`ledgerRoot`);
- the EVM account root (`EvmAccounts.root()`), currently a deterministic SHA-256 hash over sorted address/nonce/balance tuples.

The runtime consensus state in `chain/core.js` is broader:

```js
{ ledger, stakes, jailed, evm? }
```

Therefore V1 is not a complete commitment to all consensus state: validator stake and jailed status are replay-derived but omitted from the composite state root. This distinction must be explicit in protocol documentation and APIs.

The current EVM root is **not** an Ethereum Merkle Patricia Trie root. The current EVM slice supports value transfers with nonce and balance only; contract code and storage are not part of this state model.

## 2. Goals

A future state commitment should:

1. Commit to every consensus-relevant mutable state component.
2. Be deterministic across implementations and independent nodes.
3. Use explicit domain separation and canonical encodings.
4. Be versioned so old chains remain replayable without reinterpretation.
5. Permit future state components to be added only through an explicit protocol version.

## 3. Proposed V2 component model

The candidate state vector is:

- `ledgerRoot`: SNN balances, nonces, withdrawal replay markers, and any other ledger-owned mutable fields.
- `validatorRoot`: sorted validator public keys with exact integer stake and jailed/active status.
- `evmRoot`: the EVM state root for the exact EVM feature set enabled by the chain.
- `protocolRoot`: reserved for additional mutable consensus state only when a concrete subsystem requires it; do not hash configuration twice when it is already committed by Genesis.

Candidate composition:

```text
ledgerRoot    = H("snn-ledger-v2" || canonicalLedger)
validatorRoot = H("snn-validators-v2" || canonicalValidatorEntries)
evmRoot       = EVM-specific versioned commitment
stateRootV2   = H("snn-state-v2" || ledgerRoot || validatorRoot || evmRoot)
```

Canonical validator entries must be sorted lexicographically by public key and encode stake as an unsigned decimal integer string (or a separately specified fixed-width binary integer). A jailed validator remains present in the commitment with an explicit jailed boolean; omission must not be interpreted as zero stake or active status.

The exact canonical byte encoding remains a protocol decision. Reusing `canonicalJson` is acceptable only if its treatment of object keys, strings, arrays, and integer strings is specified and frozen by cross-implementation test vectors.

## 4. Versioning and compatibility

- Do not change the meaning of `stateRootV1`.
- Do not silently add validator state to the V1 hash.
- A new root version must be selected explicitly by a new Genesis field or a clearly specified rules version.
- Genesis hashing must commit to the selected version.
- Old V1 chains must continue to replay byte-for-byte under V1 rules.
- A chain cannot switch root versions mid-history unless a separately specified activation/transition mechanism is introduced.
- No Mainnet Genesis, allocation, validator economics, or network launch settings are authorized by this document.

## 5. Required tests before implementation

1. Changing one SNN balance or nonce changes the V2 root.
2. Changing one validator stake changes the V2 root.
3. Changing jailed status changes the V2 root.
4. Changing EVM nonce or balance changes the V2 root.
5. Insertion order does not change the root.
6. Independent nodes compute the same root after replaying the same certified history.
7. A block with a wrong V2 root is rejected before state publication.
8. Sync and restart preserve the same root.
9. Existing V1 Genesis and historical blocks replay unchanged.
10. Unknown or unsupported root versions fail closed.

## 6. Open design decisions

- Whether V2 should use the existing canonical JSON encoding or a fixed binary encoding.
- Whether the EVM component remains the current SHA-256 account commitment for a transfer-only chain, or moves to an Ethereum-compatible trie only when contract code/storage are introduced.
- Whether future protocol subsystems require a separate `protocolRoot` or should be explicit named components in a later version.
- Whether proofs of individual accounts/validators are required; if so, a flat hash is insufficient and a Merkleized structure should be designed before activation.

## 7. Release gates

Implementation must not begin until the encoding and version-selection rules are settled. Activation requires:

- a reviewed protocol specification and fixed test vectors;
- unit, replay, sync, restart, and multi-node determinism tests;
- compatibility tests proving V1 history is unchanged;
- successful CI on the implementation PR;
- independent security review.

Until those gates pass, V1 remains unchanged and Mainnet remains disabled.
