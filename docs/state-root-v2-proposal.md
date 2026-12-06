# State commitment V2 — design proposal (not activated)

Status: implementation present on `main`; protocol review and activation are still pending  
Tracking issue: #63  
Target: a separately approved future Testnet protocol version; **not current Testnet and not Mainnet**

## 1. Current implementation and verified repository evidence (2026-12-06)

The current `stateRootV1` commits to:
- the SNN ledger balances and nonces (`ledgerRoot`);
- the EVM account root (`EvmAccounts.root()`), currently a deterministic SHA-256 hash over sorted address/nonce/balance tuples.

The runtime consensus state in `chain/core.js` is broader:
`{ ledger, stakes, jailed, evm? }`.

Therefore V1 is not a complete commitment to all consensus state: validator stake and jailed status are replay-derived but omitted from the composite state root. The ledger also maintains withdrawal replay markers; these are derivable from its transaction history but are not explicit V1 root components. This distinction must be explicit in protocol documentation and APIs.

The current EVM root is **not** an Ethereum Merkle Patricia Trie root. The current EVM slice supports value transfers with nonce and balance only; contract code and storage are not part of this state model.

## 2. Goals

A future state commitment should:
1. Commit to every consensus-relevant mutable state component.
2. Be deterministic across implementations and independent nodes.
3. Use explicit domain separation and canonical encodings.
4. Be versioned so old chains remain replayable without reinterpretation.
5. Permit future state components to be added only through an explicit protocol version.

## 3. V2 component model

V2 commits to these named components:
- `ledgerRootV2`: SNN balances, nonces, executed treasury withdrawal IDs, and Testnet faucet recipient replay markers. Ledger transaction history remains committed by block transaction/evidence commitments and replay; it is not duplicated wholesale in this component.
- `validatorRootV2`: every validator public key, exact stake, and jailed status.
- `evmRoot`: the existing EVM account commitment for the transfer-only feature set enabled by this version. It is not an Ethereum MPT root.
  
No generic `protocolRoot` is included in V2. A future mutable subsystem must be added as a named component in a later version; do not hash Genesis configuration twice.

Normative V2 composition:
```text
ledgerRootV2    = SHA256(UTF8(canonicalJson({domain:"snn-ledger-v2",balances,nonces,withdrawals,faucetRecipients})))
validatorRootV2 = SHA256(UTF8(canonicalJson({domain:"snn-validators-v2",validators})))
stateRootV2     = SHA256(UTF8(canonicalJson({domain:"snn-state-v2",ledger:ledgerRootV2,validators:validatorRootV2,evm:evmRoot})))
```

Validator entries are arrays `[publicKey, stakeDecimalString, jailedBoolean]`, sorted by public-key byte value (lowercase hex lexical order). A jailed validator remains present. Stake is a canonical unsigned base-10 integer string: no sign and no leading zero except the value `"0"`.

Balances are represented as sorted `[address, unitsDecimalString]` pairs; nonces as sorted `[address, nonceSafeInteger]` pairs; withdrawals as sorted unique positive safe-integer decimal strings; faucet recipients as sorted unique canonical addresses extracted from faucet records. The withdrawal set is extracted from protocol ledger records carrying `withdrawalId`. Addresses and public keys must already be canonical lowercase encodings validated by their owning subsystem.

## 4. Canonical encoding decision (frozen for V2)

V2 uses the repository's existing `canonicalJson` function and SHA-256. Its protocol contract is:
- Encode the constructed plain-data value as UTF-8 bytes of `canonicalJson(value)`.
- Object keys are sorted lexicographically by JavaScript string ordering; arrays preserve their specified order.
- Strings use ECMAScript `JSON.stringify` escaping; there is no whitespace between tokens.
- V2 component builders use only plain objects, arrays, strings, booleans, null, and safe integers. BigInt, undefined, floating-point values, non-finite numbers, and implementation-specific objects are forbidden.
- All balances and stake quantities are canonical decimal strings. Nonces are non-negative safe integers. Withdrawal IDs are decimal strings in the committed array, sorted by numeric value before conversion.
- Every component has its own fixed domain string, and the composite root has its own domain string. Domain strings and field names are protocol constants, not configurable values.

This choice reuses a function already used by block and transaction commitments, but the restrictions above are stricter than the generic helper. Implementations in other languages must reproduce the exact UTF-8 bytes and SHA-256 output. Fixed cross-language test vectors are a release gate; this document alone does not claim that another implementation has been verified.

## 5. Versioning and compatibility

- Do not change the meaning of `stateRootV1`.
- Do not silently add validator or withdrawal state to the V1 hash.
- A new root version must be selected explicitly by a new Genesis field, `stateRootVersion: 2`, and that field must be included in Genesis hashing.
- Genesis validation must reject unknown versions and reject simultaneous V1/V2 selection.
- Old V1 chains must continue to replay byte-for-byte under V1 rules.
- A chain cannot switch root versions mid-history unless a separately specified activation/transition mechanism is introduced.
- The V2 root is attached to and checked on every non-genesis block of a V2 chain; a missing, malformed, or mismatched root fails closed.
- No Mainnet Genesis, allocation, validator economics, or network launch settings are authorized by this document.

## 6. Required tests before activation

1. Changing one SNN balance or nonce changes the V2 root.
2. Changing an executed withdrawal ID changes the V2 root.
3. A faucet replay marker changes the V2 root even when balances are identical to a genesis-minted state.
4. Changing one validator stake changes the V2 root.
5. Changing jailed status changes the V2 root.
6. Changing EVM nonce or balance changes the V2 root.
7. Insertion order does not change each component root.
8. Independent nodes compute the same root after replaying the same certified history.
9. A block with a wrong, missing, or malformed V2 root is rejected before state publication.
10. Sync and restart preserve the same root.
11. Existing V1 Genesis and historical blocks replay unchanged.
12. Unknown or unsupported root versions fail closed.
13. Fixed canonical byte/hash vectors are checked, including empty state and non-ASCII string escaping at the generic encoding boundary.

## 7. Release gates

Implementation and activation are separate. The opt-in `stateRootVersion: 2` implementation is present on `main`; it includes Genesis selection, V2 root attachment and validation, and EVM node/RPC gating. The following verification evidence is recorded on the current `main` history:
- PR #113 added the Genesis faucet-block replay commitment regression test.
- PR #115 added validator identity and set-membership mutation tests (key replacement, validator addition, and validator removal).
- PR #118 added a same-balance mutation test proving that distinct executed treasury withdrawal IDs produce distinct V2 ledger roots.
- PR #119 added a same-balance mutation test proving that a Testnet faucet replay marker changes the V2 ledger root independently of the resulting balance.
- PRs #118 and #119 passed the Node test suite, CodeQL, Semgrep, and OSV dependency scans in GitHub Actions; benchmark jobs were skipped as expected for test-only changes.
- Current `main` includes these changes through commit `e7860be72b68c8a8b296f75a1b89e1fdb8724e4b`.
- These are repository CI results, not an independent protocol audit or proof of production readiness.

Existing V1 chains remain unchanged; no current Testnet or Mainnet configuration has selected V2. Activation requires:
- a reviewed protocol specification and fixed test vectors;
- unit tests for Genesis selection, block-root attachment/rejection, EVM node/RPC behavior, replay markers, and canonical vectors;
- full-chain replay, sync, restart, and multi-node determinism tests for V2;
- compatibility tests proving V1 history is unchanged;
- successful CI on the implementation PR (the current-main checks above satisfy this repository-CI item for the current code snapshot; rerun after any subsequent code change);
- independent protocol/security review by reviewers who did not implement V2;
- external multi-machine validation with independently operated nodes and documented network conditions;
- a separately approved activation/migration plan, including rollback and operator procedures.

Until those gates pass, V1 remains unchanged and Mainnet remains disabled.

## 8. Durable validator-lock handling during sync and recovery

A replay-verified peer chain is not sufficient by itself to demonstrate that a validator may discard a conflicting local consensus lock. The block commit certificate contains precommit signatures, but this protocol's block format does not carry the higher-round prevote polka needed to prove the unlock transition.

Accordingly, before persisting a locally committed or peer-synchronized candidate chain, a validator compares the candidate block at its durable lock height with the locked block hash:
- If the hashes match, normal commit/reconciliation may continue.
- If the candidate contains a different block at that height, the validator fails closed before writing the candidate chain or advancing the safety journal.
- The operator must not delete or reset the safety journal to bypass this condition. Recovery requires a separately reviewed procedure that establishes the valid consensus history and preserves anti-equivocation guarantees.

This is a conservative safety/liveness trade-off: a validator may stop when it cannot prove a safe unlock from the available certificate data. It must not silently abandon the lock merely to follow a peer's certified chain.
