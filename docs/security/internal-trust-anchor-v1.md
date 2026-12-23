# Internal trust anchor v1: monotonic counter, StateRoot, and anchor quorum

**Status:** design, isolated verifier/store module, offline operator key tooling, and an opt-in startup rollback guard only. It is not wired into block headers, consensus, validator signing, or production activation. Production signing stays disabled until the full design is built end to end, reviewed, the owner approves the anchor set, and activation is explicitly decided.

**Owner decision:** on 2026-12-22 the owner approved building the rollback-resistant anchor inside SmartNode Network itself: a monotonic security counter and StateRoot hash committed by block headers, with majority-quorum signatures from independent anchors, failing closed on any doubt. This document defines the design and the first isolated building block. It does not activate any part of it.

## 1. Goal and safety rule

A local chain database, local safety journal, and local checkpoint file can all be restored together to an older, internally consistent snapshot. Hash chains, file locks, fsync, and file permissions cannot detect that kind of rollback. A trust anchor must make an old state prove freshness against an independently held monotonic value.

The rule is fail closed: if the counter, StateRoot, checkpoint chain, anchor policy, or quorum is missing, stale, conflicting, unverifiable, or unavailable, the node must not sign, finalize, or accept the checkpoint as current.

This v1 design has two layers:

1. **Future block-header fields:** a monotonic security counter and a StateRoot hash committed in each block header under an explicit protocol version. Adding these fields changes consensus and needs a separate protocol-version and migration plan. **No header field is added in this piece.**
2. **Anchor checkpoints:** a separately signed statement over `(chainId, genesisHash, counter, height, blockHash, StateRoot, previousCheckpointHash)`. A majority of independent anchors signs it. This piece implements only checkpoint verification and a local persisted high-water store in `node/anchor-quorum-store.js`.

## 2. Threat model

| Threat | Attack | Required defense |
|---|---|---|
| Rollback | Restore chain data, consensus journal, and local anchor file together to an older snapshot. | The header counter and a checkpoint signed by independent anchors must be newer than or equal to the anchored high-water mark. A lower counter is rejected as stale. A restored local checkpoint file alone cannot prove freshness after its own rollback; deployment must compare against anchors/headers outside that rollback domain. |
| Fork | Present a different history at the same height or counter, with a different `blockHash` or `StateRoot`. | Checkpoints bind `chainId`, `genesisHash`, `height`, `blockHash`, and `StateRoot`. Two different payloads at the same counter are equivocation and are rejected. Valid conflicting checkpoints from two quorums are a safety incident and must stop signing. |
| Replay | Reuse an old checkpoint, an old signature, or a checkpoint from another chain or anchor-set version. | Signatures cover the full canonical payload including `chainId`, `genesisHash`, `anchorSetVersion`, counter, height, hashes, and previous-checkpoint hash. An exact repeat of the highest checkpoint is rejected as a duplicate. An older counter is rejected as stale. A non-null previous hash on the first local checkpoint is rejected. |
| Equivocation | One or more anchors sign two different checkpoints for the same counter, or the same anchor signs twice in one envelope. | Duplicate anchor IDs in one envelope are rejected. Distinct anchor IDs with invalid signatures are rejected. A valid conflicting payload at the same counter is rejected as equivocation. The module does not create slashing evidence; it halts and leaves evidence in the rejected input for operators. |
| Colluding anchors | A set of anchors with at least the threshold signs a false rollback or a competing fork. | Majority threshold plus independence is the only barrier. With four independent anchors and a 3-of-4 threshold, two colluding anchors cannot form a valid quorum; three or four can. The module cannot detect real-world collusion or shared administration. Above-threshold collusion is outside the safety claim. |
| Unknown or weak keys | Rotate in an attacker key, reuse a validator key as an anchor, or lower the threshold. | The anchor policy is pinned at store construction. Unknown signer IDs are rejected. The policy requires at least three anchors, unique anchor ID, unique operator ID, unique public key, and a strict majority threshold. The module does not support unauthenticated policy changes. |
| State mismatch | Sign a valid checkpoint whose StateRoot does not match the locally computed StateRoot for the same chain and height. | The caller supplies the locally computed StateRoot to `accept`/`verifyAnchorCheckpoint`. Any mismatch is rejected before persistence. |
| Storage tamper or corruption | Edit, truncate, reorder, duplicate, or inject a record in the local checkpoint file. | The local store is an append-only JSONL file with sequence numbers and a SHA-256 hash chain. Every reopen re-verifies record hashes and every checkpoint signature. Any partial tail, altered record, broken link, or duplicate record fails closed. |
| Local rollback of the store itself | Replace the whole local checkpoint file with an older valid file. | The isolated file store cannot detect this alone. Production freshness requires the counter/StateRoot in headers plus independently operated anchors or an independently trusted published checkpoint. |

## 3. Checkpoint record format

The canonical payload has exactly these fields:

```json
{
  "protocol": "SNN-ANCHOR-CHECKPOINT-V1",
  "anchorSetVersion": 1,
  "chainId": "snn-testnet",
  "genesisHash": "<64 lowercase hex>",
  "counter": 1,
  "height": 100,
  "blockHash": "<64 lowercase hex>",
  "stateRoot": "<64 lowercase hex>",
  "previousCheckpointHash": null
}
```

- `counter` is a safe positive integer. It is the monotonic security counter. It must strictly increase across accepted checkpoints. Gaps are allowed; a gap means no checkpoint was recorded for those counters.
- `height` is the referenced block height. `blockHash` binds the selected fork at that height.
- `stateRoot` is the StateRoot the local node computed for that chain and height. The verifier checks it against the caller's local value.
- `previousCheckpointHash` is `null` for the first checkpoint in a chain, otherwise the SHA-256 hash of the prior canonical signed payload.
- The signing bytes are `UTF8("SNN-INTERNAL-TRUST-ANCHOR-CHECKPOINT-V1\n") || UTF8(canonicalJson(payload))`.
- `checkpointHash = SHA-256(signing bytes)`. It is the previous-link value for the next checkpoint.
- The signature envelope is `{ "payload": <payload>, "signatures": [{ "anchorId": "...", "signature": "<128 lowercase hex Ed25519>" }] }`. Signatures are sorted by anchor ID in normalized output. Signing the payload only means signature order cannot change its meaning.
- Payload field values are strict: no extra fields, no accessors, no hidden properties, and no unknown protocol version.

The isolated module exports `anchorCheckpointSigningBytes`, `anchorCheckpointHash`, `validateAnchorPolicy`, `anchorRevocationSigningBytes`, `validateAnchorRevocations`, `verifyAnchorCheckpoint`, and `AnchorQuorumStore`.

## 4. Anchor policy, quorum, and independence rules

A pinned policy is:

```json
{
  "version": 1,
  "threshold": 3,
  "anchors": [
    { "anchorId": "anchor-1", "operatorId": "operator-1", "publicKey": "<64 lowercase hex>" },
    { "anchorId": "anchor-2", "operatorId": "operator-2", "publicKey": "<64 lowercase hex>" },
    { "anchorId": "anchor-3", "operatorId": "operator-3", "publicKey": "<64 lowercase hex>" },
    { "anchorId": "anchor-4", "operatorId": "operator-4", "publicKey": "<64 lowercase hex>" }
  ]
}
```

Rules enforced by the module:

- At least 3 anchors and at most 64 anchors.
- `threshold` must be greater than half the anchor count and no larger than the count. A 2-of-4, 1-of-3, or 1-of-1 policy is rejected. A 3-of-4 policy is the reference profile.
- Each `anchorId`, `operatorId`, and Ed25519 public key must be unique. Duplicate values are rejected as a policy independence error.
- Every signature must come from a distinct known anchor in the pinned set. Unknown anchors, duplicate signer IDs, malformed signatures, and invalid signatures are rejected. The count of valid distinct signatures must meet the threshold.
- The checkpoint `anchorSetVersion` must equal the pinned policy version.
- The Ed25519 signature covers the domain-separated canonical signing bytes above.

Rules the module cannot verify and that operators must enforce:

- An anchor key must be held by an independent operator in a separate administrative, cloud, and key-custody domain from the other anchors and from validators. Separate entries with different text labels are not proof of independence.
- Anchor keys must not be validator signing keys, validator peer TLS keys, or mining keys.
- A 3-of-4 policy tolerates one Byzantine or unavailable anchor. It does not tolerate two Byzantine anchors or two unavailable anchors. Do not lower the threshold during an outage; halt instead.
- Policy rotation or adding/removing anchors is a governance action that needs a new `anchorSetVersion` and a reviewed transition. This module does not implement rotation and will reject a checkpoint from a different version.

## 5. Provisioning rules

- Provision anchors before enabling any production signing that depends on them. Use a reviewed release/configuration channel to distribute the pinned policy, not a file served by an untrusted node.
- Use at least four anchors operated by separate people or organizations with separate admin credentials. Three is the minimum accepted by the module, but it gives no tolerance for one unavailable anchor.
- Keep anchor private keys outside node data directories, mining hosts, and validator hosts. Use hardware-backed key custody or clearly documented isolated signing infrastructure.
- Record the policy version, public keys, operator IDs, activation time, and backup location in the operator runbook.
- Use the offline `scripts/anchor-key-tool.js` to generate keys and public manifest entries. Never copy a key file to a node data directory or a shared host.
- Do not reuse keys across anchor set versions or chains.
- Start with a pinned initial checkpoint at the first activation counter if possible. A store with no prior checkpoint accepts a first checkpoint with `previousCheckpointHash: null`; if an older checkpoint is known to exist, the operator must provision the trusted highest checkpoint instead of accepting a new first checkpoint.

## 6. Recovery rules

- A stale `.lock` file after a crash is intentional fail-closed behavior. Confirm that no process holds the store, inspect the ledger and its highest checkpoint, then remove the lock manually. The store never removes a stale lock on its own.
- A corrupt, truncated, reordered, or hash-mismatched ledger fails closed on open with `ANCHOR_STORE_CORRUPT`. Do not truncate it or start an empty file to hide the error. Preserve the file for review and recover only from a verified backup or independently published checkpoints.
- A restored local ledger is acceptable only if its highest checkpoint is not older than the trusted highest checkpoint known from independent anchors or from the chain header. If it is older, the node must not resume signing; it must resync and verify the missing checkpoints.
- If a valid checkpoint conflicts with the highest stored checkpoint at the same counter, treat it as equivocation. Stop, preserve both checkpoints and signatures, identify the signing anchors, and do not choose one automatically.
- If the anchor quorum is unavailable or below threshold, the node halts or remains read-only. A timeout, cached checkpoint, or operator bypass is not permission to continue signing.
- Loss of an anchor key requires a reviewed policy-version transition. Loss of more than the tolerated number of anchors stops signing until the owner approves a recovery procedure.
- The local store is single-writer. A second process on the same path fails with `ANCHOR_STORE_LOCKED`. It does not participate in coordination.

## 7. Failure modes and error codes

| Code | Meaning | Result |
|---|---|---|
| `ANCHOR_POLICY_INVALID` | Malformed policy, fewer than 3 anchors, or invalid anchor fields. | Reject before use. |
| `ANCHOR_POLICY_THRESHOLD_INVALID` | Threshold is zero, too large, or not a strict majority. | Reject policy. |
| `ANCHOR_POLICY_INDEPENDENCE_INVALID` | Duplicate anchor ID, operator ID, or public key. | Reject policy. |
| `ANCHOR_CHECKPOINT_INVALID` | Malformed payload/signature envelope, wrong protocol, extra fields, or accessors. | Reject checkpoint. |
| `ANCHOR_CHAIN_MISMATCH` | Wrong chain ID or genesis hash. | Reject checkpoint. |
| `ANCHOR_POLICY_VERSION_MISMATCH` | Checkpoint anchor-set version differs from pinned policy. | Reject checkpoint. |
| `ANCHOR_STATE_ROOT_MISMATCH` | Checkpoint StateRoot differs from the local computed StateRoot. | Reject before persistence. |
| `ANCHOR_UNKNOWN_SIGNER` | Signature names an anchor not in the pinned set. | Reject checkpoint. |
| `ANCHOR_DUPLICATE_SIGNER` | Same anchor ID appears twice in one envelope. | Reject checkpoint. |
| `ANCHOR_SIGNATURE_INVALID` | Signature fails Ed25519 verification or covers another payload. | Reject checkpoint. |
| `ANCHOR_QUORUM_SHORTFALL` | Fewer valid distinct non-revoked signatures than the threshold. | Reject checkpoint. |
| `ANCHOR_REVOCATION_INVALID` | Malformed revocation list or revocation record. | Reject before use. |
| `ANCHOR_REVOCATION_UNKNOWN_ANCHOR` | Revocation names an anchor outside the pinned policy. | Reject before use. |
| `ANCHOR_REVOCATION_KEY_MISMATCH` | Revocation public key differs from the pinned policy key. | Reject before use. |
| `ANCHOR_REVOCATION_SIGNATURE_INVALID` | Revocation self-signature fails Ed25519 verification. | Reject before use. |
| `ANCHOR_REVOCATION_DUPLICATE` | More than one revocation names the same anchor. | Reject before use. |
| `ANCHOR_CHECKPOINT_DUPLICATE` | Exact checkpoint hash already equals the highest accepted checkpoint. | Reject; no state change. |
| `ANCHOR_CHECKPOINT_STALE` | Counter is lower than the highest accepted counter. | Reject; no state change. |
| `ANCHOR_CHECKPOINT_EQUIVOCATION` | Counter equals the highest accepted counter but the payload hash differs. | Reject; halt for review. |
| `ANCHOR_CHECKPOINT_PREVIOUS_MISMATCH` | First checkpoint has a non-null previous hash, or a later checkpoint does not link to the highest accepted hash. | Reject; no state change. |
| `ANCHOR_STORE_CORRUPT` | Partial tail, bad JSON, broken record hash chain, wrong record order, or invalid stored checkpoint/signature. | Fail closed on open. |
| `ANCHOR_STORE_LOCKED` | Another writer holds the lock or a stale lock exists. | Fail closed. |
| `ANCHOR_STORE_FULL` | Configured record limit reached. | Reject new checkpoint; no pruning. |
| `ANCHOR_STORE_WRITE_FAILED` | Append or fsync failed. | Fail closed; the open store becomes poisoned. |
| `ANCHOR_STORE_POISONED` | A previous uncertain write failed. | Restart from disk and inspect before further use. |
| `ANCHOR_STORE_CLOSED` | Store was closed. | Reject operation. |
| `ANCHOR_STORE_IO_ERROR` | Lock, close, or filesystem operation failed. | Fail closed. |

## 8. Explicit limits while validator and anchor count is small

This design is honest about its strength:

- **With one, two, or three anchors there is little or no real independence.** The module accepts at least three anchors, but three independent operators are the minimum meaningful deployment. One owner running several anchors under one cloud account is one failure domain, not three.
- **A 3-of-4 quorum is weak if operators are few or related.** It tolerates one bad or offline anchor. It does not protect against two compromised operators, a shared deployment system, a shared key store, or coercion of the owner group.
- **Above-threshold anchor collusion cannot be prevented by cryptography.** If enough anchors collude, they can sign a rollback or fork. The header counter and StateRoot make the event detectable and attributable after the fact, but do not stop it automatically.
- **Availability may stop before safety is at risk.** If fewer than the threshold of anchors are reachable or agree, the node must stop. Do not reduce the threshold to restore liveness.
- **The isolated local store is not yet rollback-resistant by itself.** It persists and verifies the highest accepted checkpoint, but an attacker who restores the whole local file can roll it back. Full resistance requires the header fields and independently operated anchors, plus a trusted highest-checkpoint source for recovery.
- **No header, consensus, or production signing protection exists yet.** The block-header counter/StateRoot change, consensus integration, migration path, and validator signing gate are future work and require review.
- **The module does not check real-world independence.** It enforces unique labels and keys only. Operational audits, separate credentials, and geographic/organizational separation are required.
- **This is not a substitute for consensus or independent security review.** It does not protect user funds until integrated and reviewed.

## 9. What this piece does not change

- No change to block headers, Genesis, consensus rules, validator permissions, rewards, fees, issuance, or Mainnet economics.
- No change to validator signing paths, remote signer paths, or `signer-cli`.
- No block-header activation flag, default enablement, or automatic checkpoint production. The startup rollback guard in section 12 is opt-in and off by default.
- No new network service or dependency.
- No claim that Testnet or Mainnet is ready.

## 10. Validation and next gate

`tests/anchor-quorum-store.test.js` covers majority persistence and reopen continuity, quorum shortfall, duplicate/unknown/invalid signatures, payload tamper, StateRoot mismatch, wrong chain/genesis/version, duplicate and stale checkpoints, same-counter equivocation with a full quorum, bad previous-checkpoint linkage, policy independence and threshold rejection, tampered/partial store files, writer locking and stale locks, failed writes with poisoning, malformed/accessor-backed input, and revocation handling. `tests/anchor-key-tool.test.js` covers key generation, file modes, secret-free output, self-signed entries, manifest verification, duplicate anchors and keys, replay and rollback, epoch gaps, rotation history, revocation, and quorum-store revocation integration. `tests/startup-rollback-guard.test.js` covers rollback detection, equal and higher counters, floor advancement, corrupt and missing checkpoint files, bad signatures, revocation-driven quorum shortfall, guard-off compatibility, floor persistence across restarts, restored-floor backup detection, and concurrent startup writers.

Before any production signing enablement, the project still needs:

1. A reviewed protocol-version change that adds `securityCounter` and `stateRoot` to block headers and defines how nodes validate them.
2. A defined checkpoint creation/distribution protocol and trusted bootstrap/recovery procedure.
3. A reviewed anchor policy with real independent operators and key custody.
4. Wiring into the signing freshness gate with explicit fail-closed tests and crash/rollback drills.
5. Independent security review and explicit owner activation decision. Until then production signing stays disabled.

## 11. Operator runbook: anchor key provisioning and rotation

All commands below are offline. `scripts/anchor-key-tool.js` makes no network calls. Treat key files as secrets and manifest files as public data. The owner must approve the anchor set and the pinned policy before any production use.

### 11.1 Generate an anchor key and provisioning entry

```bash
node scripts/anchor-key-tool.js generate \
  --key-file /secure/offline/anchor-1.key.json \
  --anchor-id anchor-1 \
  --operator-id operator-1 \
  --operator-name "Operator One" \
  --epoch 1

node scripts/anchor-key-tool.js entry \
  --key-file /secure/offline/anchor-1.key.json \
  --out /secure/offline/anchor-1.entry.json
```

- `generate` writes the key file with mode `0600`, refuses to overwrite an existing path, and prints only public metadata. It never prints private key material.
- Keep the key file on an offline or hardware-backed host with restricted access. Do not copy it to a node data directory, mining host, validator host, or shared repository.
- The entry file contains the anchor ID, operator ID and name, public key, creation time, key epoch, and a self-signature by the anchor key. It is safe to distribute. Verify that the public key in the entry matches the public key printed by `generate` through a separate authenticated channel.

### 11.2 Build and distribute the public manifest

The anchor coordinator collects one public entry per anchor and builds the initial manifest:

```bash
node scripts/anchor-key-tool.js init \
  --entry anchor-1.entry.json \
  --entry anchor-2.entry.json \
  --entry anchor-3.entry.json \
  --entry anchor-4.entry.json \
  --out manifest-rev1.json

node scripts/anchor-key-tool.js verify --manifest manifest-rev1.json
```

- Distribute the manifest through a reviewed configuration or release channel, not through an untrusted node. Operators and nodes must pin the manifest revision and its public keys.
- `verify` rejects duplicate anchor IDs at the same epoch, replayed epochs, epoch gaps, duplicate public keys, malformed entries, operator changes across epochs, and invalid self-signatures.
- Keep every previous manifest. To detect a rollback or rewritten history, verify against the last trusted manifest:

```bash
node scripts/anchor-key-tool.js verify --manifest manifest-rev2.json --previous manifest-rev1.json
```

- Map the verified current entries into the pinned quorum-store policy (`anchorId`, `operatorId`, `publicKey`) and bump `anchorSetVersion` only through the reviewed policy transition process.

### 11.3 Rotate an anchor key

Generate the next epoch key for the same anchor and operator, then publish a new manifest:

```bash
node scripts/anchor-key-tool.js generate \
  --key-file /secure/offline/anchor-1-epoch2.key.json \
  --anchor-id anchor-1 \
  --operator-id operator-1 \
  --operator-name "Operator One" \
  --epoch 2

node scripts/anchor-key-tool.js rotate \
  --manifest manifest-rev1.json \
  --key-file /secure/offline/anchor-1-epoch2.key.json \
  --out manifest-rev2.json

node scripts/anchor-key-tool.js verify \
  --manifest manifest-rev2.json \
  --previous manifest-rev1.json
```

- The new manifest keeps the full entry history. The retired epoch stays in the manifest so continuity is auditable.
- Rotation requires the exact next epoch (`N+1`), a new public key, the same operator identity, and an anchor that is not revoked. Wrong epoch, reused key, operator change, unknown anchor, or rotation after revocation fails closed.
- A policy that uses the new key needs a new `anchorSetVersion`; do not mix keys from different epochs under one pinned policy.

### 11.4 Revoke an anchor

Use the current epoch key to sign a revocation with a reason and timestamp:

```bash
node scripts/anchor-key-tool.js revoke \
  --manifest manifest-rev2.json \
  --key-file /secure/offline/anchor-1-epoch2.key.json \
  --reason "key compromise" \
  --out manifest-rev3.json

node scripts/anchor-key-tool.js verify \
  --manifest manifest-rev3.json \
  --previous manifest-rev2.json
```

- The revocation record is self-signed by the current anchor key and names the anchor ID, epoch, public key, reason, and revocation time. Tampered, forged, duplicate, unknown, or stale-key revocations fail verification.
- A manifest with a revoked anchor cannot rotate that anchor again. Removing a revocation from a later manifest fails the `--previous` history check.
- Pass the verified `revocations` array (for example `manifest.revocations`) to `verifyAnchorCheckpoint` and `AnchorQuorumStore` as the `revocations` option. Signatures from revoked anchors are still checked, then excluded from quorum. If the remaining non-revoked signatures do not meet the threshold, the checkpoint fails closed with `ANCHOR_QUORUM_SHORTFALL` or another existing error. If they still meet the threshold, the checkpoint is accepted and the ignored signer appears in `revokedSigners`.
- Without a revocation list, the existing API works unchanged.

### 11.5 Recover a lost or compromised anchor key

- If the key is lost or compromised, do not create an unofficial replacement key for the same epoch. Publish a signed revocation with the current key if it is available, and stop relying on that anchor for quorum.
- If the current key is unavailable, the owner must approve an explicit recovery or policy-version transition. A new key with the same anchor ID must use the next epoch and keep the old history; if that is impossible, treat the old anchor as retired and add a new anchor ID through a reviewed manifest and policy change. Never lower the quorum threshold to restore signing.
- If fewer than the threshold of independent anchors remain usable, nodes halt or stay read-only. Recover only after enough independent anchors are restored or replaced, reviewed, and pinned. Preserve old keys, manifests, and revocation records for audit.
- The isolated store re-verifies stored checkpoints with the supplied revocation list on reopen. If a previously stored checkpoint no longer meets quorum under the new revocation list, the store fails closed; do not bypass it by deleting the ledger.

## 12. Startup rollback guard (opt-in, off by default)

The startup guard uses the verified public manifest and policy from this document. It also uses a signed checkpoint file supplied by the operator. It does not add block-header fields, change consensus rules, or enable signing.

### 12.1 Enable the guard

The guard is off unless the operator supplies `--rollback-guard`. When it is off, node startup is unchanged and no checkpoint or floor file is read or created.

```bash
node node/cli.js --mode relay --port 8001 \
  --data ./data/node-1 --genesis ./net/genesis.json \
  --identity ./net/node-identity.json --trust ./net/trust.json \
  --rollback-guard \
  --rollback-guard-checkpoint /secure/checkpoints/current-checkpoint.json \
  --rollback-guard-policy /secure/checkpoints/pinned-policy.json \
  --rollback-guard-revocations /secure/checkpoints/manifest-rev3.json \
  --rollback-guard-state-root <64 lowercase hex StateRoot>
```

Options:

- `--rollback-guard-checkpoint`: required with the flag. Path to one signed checkpoint envelope `{ "payload": ..., "signatures": [...] }` in the format from section 3.
- `--rollback-guard-policy`: required with the flag. Path to the pinned policy from section 4. The policy must match the manifest and anchor-set version approved by the owner.
- `--rollback-guard-revocations`: optional. Path to a JSON revocations file, or to a manifest-like object whose `revocations` array is supplied to the guard. Use this when anchor revocations are configured. Revoked signatures still verify, then do not count toward quorum.
- `--rollback-guard-ledger`: optional. Path to the append-only checkpoint floor. Default: `<data-dir>/anchor-checkpoints.jsonl`. It uses the existing `AnchorQuorumStore` append-only high-water file.
- `--rollback-guard-state-root`: optional. Expected StateRoot for this checkpoint. If omitted, the guard uses the StateRoot inside the signed checkpoint payload. Until block headers commit the StateRoot, the checkpoint StateRoot is not compared with a locally computed chain StateRoot. Supply it explicitly when the expected value is known from another trusted source.

Keep the checkpoint, policy, revocations, and manifest files outside the node data directory on an operator-controlled host. A copy inside the data directory can be rolled back with the node.

### 12.2 Obtain and place the checkpoint file

1. Obtain the current checkpoint envelope and pinned policy from the reviewed release or configuration channel. Do not fetch them from an untrusted node.
2. Verify the checkpoint signatures and quorum through the public manifest and revocation records. Use the operator's separate verification step when available.
3. Place the checkpoint, policy, and revocations files in a protected directory on the node host. Make them readable only by the node service account. Do not use symlinks.
4. Before replacing the checkpoint file, keep the previous file for audit. Replace the checkpoint file atomically, and ensure the policy and revocations files match the same anchor-set version.

### 12.3 What the guard checks at startup

The CLI runs the guard before node initialization, before any server listener, signing, or mining work. The append-only floor keeps its own single-writer lock through `AnchorQuorumStore`.

1. It reads the checkpoint file as a regular, bounded, non-symlink file and rejects duplicate JSON keys.
2. It verifies the checkpoint with `verifyAnchorCheckpoint`: protocol, chain ID, Genesis hash, anchor-set version, StateRoot when configured, signatures, threshold quorum, and revocations when configured.
3. It compares the verified checkpoint counter with the persisted floor in `AnchorQuorumStore` and any explicitly supplied stored counter.

Rules:

- A valid higher checkpoint that links to the persisted floor advances the appended floor.
- An equal checkpoint is accepted and does not append a duplicate record.
- A valid older checkpoint is accepted only because the floor is higher; it never lowers the floor.
- If the persisted floor is below the verified checkpoint and the checkpoint does not continue the stored floor, or an explicit stored counter is below the checkpoint counter, startup fails with `STARTUP_ROLLBACK_DETECTED`.
- A missing, corrupt, malformed, stale-link, wrong-chain, or bad-signature checkpoint file fails closed. Startup stops before any server listener or signer work starts.

### 12.4 Failure meanings

| Code or error | Meaning | Operator action |
|---|---|---|
| `STARTUP_ROLLBACK_GUARD_CHECKPOINT_MISSING` | The checkpoint path is absent or not readable as a regular file. | Place the approved checkpoint file and restart. Do not disable the guard to bypass the check. |
| `STARTUP_ROLLBACK_GUARD_CHECKPOINT_CORRUPT` | The file is not valid strict JSON, is a symlink, is too large, or fails file checks. | Preserve the file for review and replace it with a verified copy from the trusted channel. |
| `STARTUP_ROLLBACK_DETECTED` | The stored security counter is below the verified checkpoint counter. This is a rollback or a non-continuing floor. | Stop. Preserve the data directory and floor file. Restore the node from a verified backup at or above the checkpoint and resync. Do not delete the floor. |
| `ANCHOR_SIGNATURE_INVALID` | A checkpoint signature is invalid or covers another payload. | Reject the file. Obtain a correctly signed checkpoint. |
| `ANCHOR_QUORUM_SHORTFALL` | Too few valid non-revoked signatures remain for the threshold. | Halt. Restore enough independent anchors or update the reviewed policy; do not lower the threshold. |
| `ANCHOR_CHAIN_MISMATCH` or `ANCHOR_POLICY_VERSION_MISMATCH` | Checkpoint, Genesis, chain, or anchor-set version does not match the pinned policy. | Use the checkpoint and policy for this chain and anchor-set version. |
| `ANCHOR_STATE_ROOT_MISMATCH` | The checkpoint StateRoot differs from the explicitly configured expected StateRoot. | Check the chain state and checkpoint. Do not bypass the mismatch. |
| `ANCHOR_REVOCATION_*` | The revocation file is malformed, forged, duplicate, or names an unknown anchor or wrong key. | Fix the revocation file from the signed manifest and restart. |
| `ANCHOR_STORE_CORRUPT` or `ANCHOR_STORE_LOCKED` | The append-only floor is corrupt, another writer holds it, or a stale lock exists. | Stop. Preserve the floor. Confirm no node process runs, inspect the file, and recover only from a verified floor. |
| `STARTUP_ROLLBACK_GUARD_CONFIG_INVALID` | Guard options are missing or conflicting, or the policy/profile file is invalid. | Fix the node configuration. |

A clean startup failure is intentional. Do not remove the guard or delete the floor file to make the node start. The guard exits with a startup error and does not serve signing or mining work.

### 12.5 Limits

- The guard is a startup check. It does not yet compare against block-header counters because the header fields are not implemented.
- An attacker who restores both the node data directory and the external checkpoint file to the same old snapshot can still present a consistent older state. Keep the checkpoint under separate operator control and update it from the reviewed channel.
- A first run with no recorded floor records the verified checkpoint as the initial floor. This cannot detect a rollback that happened before the guard was first enabled. Choose the first checkpoint from a trusted source.
- The floor is local append-only storage. It detects a restored old floor together with a newer external checkpoint. Full remote or hardware monotonic protection still requires the future header counter and independent anchor operations.
- The guard never signs, mines, or accepts checkpoint writes from the network. It only verifies an operator file at startup.

Production signing stays disabled until the block-header and consensus design is implemented end to end, reviewed, and the owner explicitly approves both the design and the real anchor set.
