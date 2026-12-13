# Witness committee canonical encoding and deterministic vectors

Date: 2026-12-13  
Status: **interoperability proposal and offline test vectors only; not an activated protocol rule**  
Related: `docs/security/witness-per-operation-random-committee-design.md`

## 1. Scope and safety boundary

This document makes the candidate byte-level encoding testable across independent implementations. It does not implement a registry, randomness beacon, committee selector, signer integration, or consensus rule. The encoding below is a candidate for review. It must not be used by a production signer until the owner approves the wire format, the beacon construction is selected, and independent implementations pass the same vectors.

The current Witness receipt serializer is not automatically the committee-context serializer. Reuse of its restricted JSON approach is a proposal, not an assertion that the existing receipt module already validates these new schemas.

## 2. Canonical JSON subset

Candidate encoding: RFC 8785 JSON Canonicalization Scheme (JCS), restricted to the schemas in this document.

Requirements:

- UTF-8 output, no byte-order mark.
- Object keys sorted exactly as RFC 8785 specifies (UTF-16 code-unit ordering).
- No insignificant whitespace.
- Strings must contain Unicode scalar values only; reject unpaired surrogates.
- Values may only be strings, booleans, null, arrays, and objects. For these protocol schemas, numeric JSON values are prohibited.
- All heights, rounds, versions, and counters are canonical base-10 strings matching `0|[1-9][0-9]*`; no sign, whitespace, exponent, or leading zero.
- Hashes and public keys use lowercase fixed-length hexadecimal.
- Identifiers use the existing conservative ASCII identifier grammar: `[A-Za-z0-9._:-]{1,128}`.
- Reject duplicate JSON object keys during parsing, unknown fields, missing fields, invalid UTF-8, non-canonical wire encodings where canonical bytes are required, oversized inputs, and trailing bytes.
- Arrays have schema-defined order. Never rely on map insertion order or caller-supplied authority order.

Why strings for integers: this avoids language-specific JSON number limits and formatting differences. Each field is parsed with a field-specific unsigned-integer bound before use. A future schema may choose fixed-width binary integers, but that would be a different version.

## 3. Registry snapshot schema

The canonical snapshot object has exactly these fields:

```json
{
  "schema": "SNN-WITNESS-REGISTRY-SNAPSHOT-v1",
  "version": "12",
  "finalizedHeight": "8400",
  "finalizedBlockHash": "<64 lowercase hex>",
  "authorities": [
    {
      "authorityId": "operator-1",
      "keyId": "witness-key-1",
      "publicKey": "<64 lowercase hex>",
      "activatedAtHeight": "101",
      "expiresAtHeight": "999999",
      "state": "ACTIVE"
    }
  ]
}
```

The example is illustrative; the actual snapshot contains the complete eligible set, not just one entry.

For this candidate v1 schema, the authority record has exactly six fields shown above. The snapshot array contains only authorities that are ACTIVE at the pinned finalized height and whose key is valid at that height. Each authority ID, key ID, and public key must be unique within the snapshot. Records are sorted by the raw UTF-8 bytes of authorityId in unsigned lexicographic order. Because IDs are restricted to ASCII, this order is unambiguous across conforming implementations.

The snapshot must be reconstructed from finalized registry state. A caller cannot submit an arbitrary list and call it a finalized snapshot. The snapshot digest is:

```
SHA-256(
  UTF8("SNN-WITNESS-REGISTRY-SNAPSHOT-v1\n")
  || JCS(snapshot)
)
```

The digest is lowercase hexadecimal. The snapshot's own digest is not included inside the snapshot object.

## 4. Operation context schema

The canonical operation context has exactly these fields:

```json
{
  "schema": "SNN-WITNESS-OPERATION-CONTEXT-v1",
  "chainId": "snn-testnet",
  "genesisHash": "<64 lowercase hex>",
  "operationId": "<64 lowercase hex>",
  "requestDigest": "<64 lowercase hex>",
  "operationType": "INTENT",
  "consensusHeight": "8401",
  "consensusRound": "2",
  "finalizedContextHash": "<64 lowercase hex>",
  "registryVersion": "12",
  "registrySnapshotDigest": "<64 lowercase hex>",
  "profileId": "WITNESS-4-3-v1",
  "beaconId": "test-beacon-v1",
  "beaconRound": "9001"
}
```

No optional fields exist in v1. The operation type and profile ID are enumerated protocol values, not caller-defined free text. The full context is fixed and durably persisted before the selected beacon output is revealed. The registry version and digest must match the referenced finalized snapshot.

The context bytes are exactly `UTF8(JCS(context))`. Its digest, if needed for indexing, is:

```
SHA-256(UTF8("SNN-WITNESS-OPERATION-CONTEXT-v1\n") || contextBytes)
```

Do not substitute this context digest for the original requestDigest or operationId.

## 5. Beacon output and score encoding

The verified beacon output is exactly 32 raw bytes. Hex text is decoded to bytes before hashing; the 64 ASCII hex characters are not hashed as the beacon output.

For each authority, encode:

```
UTF8("SNN-WITNESS-COMMITTEE-SCORE-v1\n")
|| UINT32_BE(length(contextBytes))
|| contextBytes
|| beaconOutput32
|| UINT16_BE(length(authorityIdUtf8))
|| authorityIdUtf8
```

Then compute SHA-256 over the concatenated bytes. The score is the resulting 32 raw bytes.

- `UINT32_BE` and `UINT16_BE` are unsigned fixed-width big-endian integers.
- Lengths count bytes, not Unicode characters.
- The authority ID is UTF-8 encoded after ASCII grammar validation.
- Reject a context length above UINT32_MAX or authority ID length above UINT16_MAX.
- Sort by score as unsigned lexicographic 32-byte values. If scores are identical, sort by authorityId UTF-8 bytes. Select the first k members.
- No modulo reduction, floating-point conversion, locale-sensitive sorting, or random local tie-break is permitted.

This length-delimited formula supersedes the abbreviated concatenation notation in section 14 of the related design document. The score ranking does not create entropy; it only deterministically maps a verified beacon output and frozen context into a common order.

## 6. Worked vector (4-member / 3-signature profile)

All keys and hashes in this vector are synthetic test values. They are not production keys, Genesis data, or an actual beacon proof.

### 6.1 Registry snapshot input

The exact JCS UTF-8 bytes are the following one-line JSON string:

```json
{"authorities":[{"activatedAtHeight":"101","authorityId":"operator-1","expiresAtHeight":"999999","keyId":"witness-key-1","publicKey":"0101010101010101010101010101010101010101010101010101010101010101","state":"ACTIVE"},{"activatedAtHeight":"102","authorityId":"operator-2","expiresAtHeight":"999999","keyId":"witness-key-2","publicKey":"0202020202020202020202020202020202020202020202020202020202020202","state":"ACTIVE"},{"activatedAtHeight":"103","authorityId":"operator-3","expiresAtHeight":"999999","keyId":"witness-key-3","publicKey":"0303030303030303030303030303030303030303030303030303030303030303","state":"ACTIVE"},{"activatedAtHeight":"104","authorityId":"operator-4","expiresAtHeight":"999999","keyId":"witness-key-4","publicKey":"0404040404040404040404040404040404040404040404040404040404040404","state":"ACTIVE"}],"finalizedBlockHash":"1111111111111111111111111111111111111111111111111111111111111111","finalizedHeight":"8400","schema":"SNN-WITNESS-REGISTRY-SNAPSHOT-v1","version":"12"}
```

Expected registry digest:

```
21abaa40bbe155ffc26d737d6514fc16d4cb7bf1b375404b1070d393944e6e79
```

### 6.2 Operation context input

The exact JCS UTF-8 bytes are:

```json
{"beaconId":"test-beacon-v1","beaconRound":"9001","chainId":"snn-testnet","consensusHeight":"8401","consensusRound":"2","finalizedContextHash":"5555555555555555555555555555555555555555555555555555555555555555","genesisHash":"2222222222222222222222222222222222222222222222222222222222222222","operationId":"3333333333333333333333333333333333333333333333333333333333333333","operationType":"INTENT","profileId":"WITNESS-4-3-v1","registrySnapshotDigest":"21abaa40bbe155ffc26d737d6514fc16d4cb7bf1b375404b1070d393944e6e79","registryVersion":"12","requestDigest":"4444444444444444444444444444444444444444444444444444444444444444","schema":"SNN-WITNESS-OPERATION-CONTEXT-v1"}
```

Expected context byte length: `668`.

Beacon output (32 raw bytes, displayed as hex):

```
6666666666666666666666666666666666666666666666666666666666666666
```

### 6.3 Expected per-authority scores

| Authority ID | Expected SHA-256 score |
|---|---|
| operator-1 | `0443c54556fb445453dd768d1deab2563031b86bbe9a43cd66ebe039faa62784` |
| operator-2 | `8a372e89459de123f1ad1346cae13b9e93feca32e1e70d08ffd2bd3973a83527` |
| operator-3 | `ecb6ef1ffdbdafbbb0e8d2d8dae2fce3b14ce6ee2ed8c0f351e076f534a576cc` |
| operator-4 | `7afdb2e41c6fe9626f394119945b50eb5fc1ec1fb76b93af83d5b974ff014334` |

Expected ascending order:

```
operator-1
operator-4
operator-2
operator-3
```

For profile `WITNESS-4-3-v1`, the selected committee is the first four entries (all four authorities); the required quorum is three. This vector tests ordering, not Byzantine safety or a real beacon proof.

## 7. Required negative vectors

Independent implementations must reject:

- any missing, extra, duplicate, or unknown schema field;
- duplicate JSON keys before object construction;
- invalid UTF-8, unpaired surrogate, or non-canonical JCS bytes;
- uppercase or wrong-length hash/key hex;
- numeric JSON values where decimal strings are required;
- decimal strings with leading zeros, signs, exponent notation, or whitespace;
- duplicate authority ID, key ID, or public key;
- authority records not sorted by authority ID;
- non-ACTIVE, not-yet-active, expired, or revoked authority in the eligible snapshot;
- mismatch between context registry version/digest and the finalized snapshot;
- mismatch between operation context and the durable precommitted operation;
- beacon output not exactly 32 bytes, wrong beacon ID/round, invalid proof, or wrong predecessor;
- wrong domain separator, wrong length prefix, length measured in characters, or little-endian length prefix;
- profile changed after output reveal;
- any implementation using modulo reduction, locale sorting, or a non-deterministic tie-break.

## 8. Interoperability acceptance

Before activation, at least two independently implemented encoders/decoders must produce byte-identical snapshot/context encodings, identical digests, identical per-authority scores, and identical committee order for this vector and a broader randomized corpus.

The test corpus must include boundary heights/rounds, maximum allowed identifier length, non-ASCII rejection, empty/one/many authority sets, score tie handling, registry version changes, key rotation, expiry, revocation, and profile changes. Fuzzing must target the JSON parser before canonicalization so duplicate keys and malformed UTF-8 cannot be normalized away.

No runtime code is enabled by this document. Passing these vectors is necessary but not sufficient for protocol approval.
