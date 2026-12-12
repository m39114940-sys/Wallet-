# Remote signer startup reconciliation provider v1

**Status:** executable fail-closed gate with Witness record-schema v3 commitment support and signer-local CometBFT verification; no production Witness adapter is supplied.
**Scope:** prevent the standalone signer HTTPS listener from opening until local signer history, replay-verified chain state, node safety state, a v3 Witness record inclusion proof, and a CometBFT light-client update have been checked.
**Safety:** this does not approve production signing, automatic failover, Mainnet, or merge of PR #193.

## Runtime behavior

`node/signer-cli.js` requires `--startup-reconciliation-module` and `--witness-trust-anchor`. It loads the local signer journal, creates the adapter, requires the adapter's explicit `signerInstanceId`, and runs `reconcileSignerStartup()`. The HTTPS listener opens only if the gate returns `status: "reconciled"` and `signingAllowed: true`. Any missing, incomplete, stale, conflicting, or unverifiable input stops startup. There is no bypass flag.

## Adapter contract

The module exports:

```js
export async function createStartupReconciliationProvider({
  chainId, validator, genesis, dataDir, journal,
}) {
  return {
    signerInstanceId: "configured-local-signer-id",
    async readChainReplay({ challenge, chainId, validator }) {},
    async readNodeSafety({ challenge, chainId, validator }) {},
    async commitReconciliation(expected) {},
    async readWitnessProof(expected) {},
    async readCurrent({ challenge, expected }) {},
    async close() {},
  };
}
```

`signerInstanceId` must be configured locally by the adapter; it must not be copied from the remote proof. The gate compares it with the active Witness record owner.

### Required chain snapshot

- `available: true`, `complete: true`;
- `identity: { chainId, validator }`;
- monotonic `generation`, source `digest`, and `recordsDigest`;
- `genesisHash` equal to SHA-256 of canonical supplied Genesis;
- `tipHeight`, `tipHash`, and `hashAtCommittedHeight`;
- normalized replay-verified committed records, with canonical message and verified Ed25519 signature.

### Required node safety snapshot

- `available: true`, `complete: true`;
- `identity: { chainId, validator }`;
- monotonic `generation`, source `digest`, and `recordsDigest`;
- current `height`, `committedHeight`, and `committedHash`;
- normalized durable proposal/vote intents, preserving `intent` versus `signed`.

The adapter must read actual durable sources. It must not invent missing history, silently initialize a missing journal, or treat an HTTP response as proof.

## Canonical reconciliation digest v1

The gate computes `reconciliationDigest` locally; a provider cannot choose it. It then calls `commitReconciliation(expected)` to submit command tag 7 with the exact expected owner epoch, journal generation/digest, fresh challenge, and digest. The method must wait for a committed Witness state transition or fail. Its return value is only an acknowledgement and is never treated as proof; the gate next fetches and verifies the inclusion proof and light-client update independently. SHA-256 is applied to:

```
"SNN-WITNESS-STARTUP-RECONCILIATION-v1" ||
u16(1) ||
field(chainId) ||
validatorPublicKey32 ||
field(signerInstanceId) ||
genesisHash32 ||
chainGenerationU64 ||
chainDigest32 ||
chainRecordsDigest32 ||
chainTipHeightU64 ||
chainTipHash32 ||
nodeSafetyGenerationU64 ||
nodeSafetyDigest32 ||
nodeSafetyRecordsDigest32 ||
nodeSafetyHeightU64 ||
committedHeightU64 ||
(committedHeight == 0 ? 0x00 : 0x01 || committedHash32) ||
signerGenerationU64 ||
signerDigest32 ||
signerRecordsDigest32 ||
signerRecordCountU64 ||
startupChallenge32
```

All integers are unsigned big-endian. `field(x)` is u32 byte length followed by ASCII bytes. Hashes are raw 32-byte values. The v1 local signer journal has no independent generation counter, so `signerGeneration` is defined as its append-only record count; `signerDigest` still commits status changes such as intent-to-signed when the count is unchanged. The Go and Node implementations share a fixed golden vector and field-mutation tests.

## Required Witness proof

`readWitnessProof(expected)` returns an exact echo of the expected snapshot fields, including `reconciliationDigest`, plus:

- `recordProof`: the current Witness record inclusion proof, whose record must be schema v3 and include the same reconciliation digest;
- `untrustedLightBlock`: the CometBFT LightBlock update containing the header for the proof state;
- `witnessHeight`: the header height, exactly one above the committed Witness record-state height;
- `witnessAppHash`: lowercase hexadecimal AppHash matching the record proof;
- `witnessValidatorSetHash`: metadata for the independently verified Witness validator-set version.

The adapter's `commitReconciliation` method must submit a canonical tag-7 command using the configured owner authorization mechanism and wait until the command is committed. It must not return success merely because a transaction was broadcast or accepted to a mempool. The gate itself verifies the v3 record proof, active owner identity, and that the record's `journal_generation` equals `signerGeneration` while `journal_digest` equals the locally read signer-history digest. It also checks the fresh challenge, reconciliation digest, Merkle path, complete AppHash, and header-height/AppHash binding. The local trust anchor must be provisioned out-of-band; it must never be learned from the same untrusted peer that supplies the proof. The signer invokes `verifyWitnessCommitProof()` directly. No provider-supplied boolean or verification callback participates in authorization.

Do not invent a separate 3-of-4 certificate on top of CometBFT. The authenticated commit/light-client proof is the consensus evidence. Validator-set bootstrap, updates, trust period, clock drift, and rollback policy must be independently configured and verified.

## Acceptance behavior

The gate rejects wrong identity/Genesis, failed or uncommitted reconciliation submission, stale challenge, stale or changed snapshots, malformed records, invalid signatures, inconsistent committed markers, legacy v1/v2 records, wrong v3 reconciliation digest, bad Merkle paths, wrong AppHash/header height, failed light-client verification, or signer journal mutation during reconciliation. It re-reads chain/node snapshots and the signer journal before returning the startup receipt.

A v1/v2 record remains readable for audit and recovery but can never authorize the v3 startup gate. Any later Witness record transition clears the v3 reconciliation digest (and invalidates the challenge where appropriate); a fresh reconciliation command is required before signing can be authorized again.

## Test scope and production gap

The startup-gate tests use deterministic test-only providers and locally generated proof fixtures. The CLI integration fixture is not a production Witness verifier and must never be used with real keys.

No production adapter currently supplies authenticated chain/node snapshot extraction or durable Witness command submission. The signer now owns the final LightBlock verification using a protected local trust-anchor file, but anchor provisioning, rotation, and anti-rollback persistence still require implementation and review. A real adapter, trusted validator-set bootstrap/rotation, durable replicated Witness network, anti-rollback anchor, signer key isolation, crash/power-loss testing, and independent security review remain release blockers.


## Signer-local trust anchor (implementation follow-up)

The signer CLI requires `--witness-trust-anchor`. The JSON file has exact top-level fields `version`, `chainId`, `trustedLightBlock`, and `options`. It is opened without following symlinks, bounded to 8 MiB, parsed with duplicate-key rejection, and accepted only when owned by the signer OS user with no owner-write or group/other permission bits (read-only, owner-private); its immediate parent directory must be owned by that user and not group/world writable. The configured chain ID must match both the file and trusted header. The untrusted provider response cannot set or modify the trust context.

The gate performs local record proof verification, source/journal rechecks, and then calls `verifyWitnessCommitProof()` directly with a local RFC3339 wall-clock timestamp. A provider callback returning `true` is no longer part of the authorization path. This does not yet provide durable anti-rollback high-water storage, safe validator-set anchor rotation, or a production data adapter.
