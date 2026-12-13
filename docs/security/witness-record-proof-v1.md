# Witness Record Inclusion Proof v1

Status: experimental implementation on `work/witness-state-proof-2026-12-11`. This is not a production signer authorization policy and does not replace independent security review.

## Purpose

A signer or external verifier can establish that a validator's current Witness ownership record is included in a committed Witness application state. The proof binds the record to the complete Witness application hash, including the records, operations, and conflicts roots. The proof transport remains v1; the persisted record schema may be v2 (legacy challenge) or v3 (challenge plus startup reconciliation commitment).

This answers only the state-membership question. It does **not** establish that the application hash was committed by the correct CometBFT validator set. That second question requires a separately trusted light-client anchor and a verified light-block update.

## ABCI query

The experimental ABCI application exposes:

- Path: `/v1/witness/record`
- Data: exactly 32 raw bytes containing the validator public key.
- Height: `0` for the latest committed state, or the exact current store height.
- Historical heights: unsupported and rejected. The prototype does not retain historical Witness state versions.

The response contains a JSON-encoded `WitnessRecordProof`. A query failure returns a non-OK response; callers must not interpret a missing proof as authorization.

## Proof structure

Version 1 contains:

- `chain_id`, committed state `height`, and the complete validator `record`;
- the record's sorted-leaf `index` and `total`;
- for schema v3, `reconciliation_digest` (32 bytes), included in canonical record bytes and the record leaf;
- the Merkle sibling path, with an explicit left/right direction for each sibling;
- `records_root`, `operations_root`, and `conflicts_root`;
- the combined Witness `app_hash`.

All uint64 values are JSON decimal strings. Hashes and keys in the JSON record use canonical base64 encoding. The tree uses domain-separated SHA-256 hashes and duplicates no leaf when a level has an odd number of nodes: the final unpaired node is promoted unchanged to the next level.

The record proof is generated while holding the committed BlockStore lock. It is not generated from a staged FinalizeBlock candidate. The proof's height is the store's latest committed height.

## Verification layers

1. Verify the record's expected chain ID, validator public key, active status, signer instance ID, ownership epoch, journal generation, journal digest, and startup challenge. For startup authorization, require schema v3 and exact equality with the locally recomputed reconciliation digest; schema v2 is audit-only.
2. Reconstruct the record leaf and Merkle path; compare it to `records_root`.
3. Recompute the complete Witness `app_hash` from all three roots.
4. Verify a CometBFT light-block update against a trusted LightBlock obtained out-of-band.
5. Bind the record proof's AppHash to the CometBFT header at state height + 1. In CometBFT, header H carries the AppHash produced by the application commit at H-1.

The Node verifier exports `verifyWitnessRecordProof` for the state proof alone and `verifyWitnessCommitProof` for the combined light-client and state-proof check. The former must never be used as a substitute for the latter when deciding whether a remote state is committed.

## Trust and operational requirements

- The trusted LightBlock and trust options are security-critical inputs. They must come from a configured trust root, not from the same untrusted peer that supplied the proof.
- A proof does not prove that the signer process possesses or controls the private key.
- A proof does not replace a durable anti-double-sign journal, an atomic witness, key isolation, or safe ownership-transfer procedure.
- The query serves only the latest state. Do not use it for historical recovery or snapshots.
- A production implementation still needs adversarial integration tests, multi-validator trust-root rotation tests, bounded query resource controls, operational monitoring, and independent cryptographic review.

## Test vectors

The shared JSON vectors `witness/testdata/record-proof-v1.json`, `record-proof-v1-three-leaf.json`, and `record-proof-v3.json` are consumed by Go and Node tests. The v1 transport vectors cover legacy schema v2; the v3 vector proves the added commitment bytes are cross-language identical.
