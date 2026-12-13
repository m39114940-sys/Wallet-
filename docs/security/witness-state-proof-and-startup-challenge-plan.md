# Witness state inclusion proof and startup freshness challenge

**Status:** implementation plan for the experimental Witness ABCI branch only.
**Base:** `475d72f0bdbf1145c5b25643b02843045fafbce4`.
**Non-goals:** no production Witness deployment, no SmartNode consensus changes, no Testnet/Mainnet/Genesis/economic changes, no real validator keys, and no automatic signer failover.

## Why this phase is required

The startup gate now requires a nonce-bound Witness proof, but the current Witness ABCI prototype exposes no record query proof: `ExperimentalABCIApplication.Query` rejects all queries. The CometBFT commit verifier can authenticate a header/commit against an out-of-band validator set, but a header AppHash alone does not prove that the validator's Witness record contains the expected owner, generation, digest, and startup nonce.

This phase adds the missing state-membership layer and a committed freshness challenge. It remains experimental until a production quorum, trust bootstrap, and key-custody boundary exist.

## Protocol invariants

1. A proof is accepted only if the record is included in the exact Witness application hash committed by a verified CometBFT light block.
2. The proof must bind chain ID, validator public key, signer instance, active status, ownership epoch, journal generation, journal digest, and the fresh startup challenge.
3. The challenge must be committed into Witness state. Echoing a nonce in an HTTP response is not proof.
4. A challenge is a state transition with an operation ID and expected state version; exact retries are idempotent, conflicting/stale operations fail closed.
5. A proof for state height H is matched to the CometBFT header at H+1 because the header AppHash commits the application state from the previous height.
6. Version-1 Witness record encoding and historical WAL replay must remain byte-for-byte compatible. Applying a challenge upgrades only that record to schema version 2.
7. The production runtime continues to select DisabledABCIApplication. No real validator key may be connected to this prototype.

## Work cards

### Card A — committed startup challenge command

- Add `CommandChallenge` with a fixed 32-byte challenge, expected state version, owner epoch, journal generation/digest, operation ID, and authorization proof.
- Update strict command-body/envelope codecs and deterministic state-machine application.
- Add schema-version-2 challenge fields to `WitnessRecord`; preserve the exact schema-version-1 canonical bytes for existing WAL replay.
- Challenge application increments audit sequence, records the challenge sequence, and does not change the journal generation/digest.
- Reject empty/reused challenge values, wrong owner/epoch/generation/digest, stale state version, and unauthorized commands.

Acceptance: Go codec/state-machine tests prove canonical roundtrip, exact retry, stale/conflicting rejection, and unchanged v1 app hashes for historical WAL replay.

### Card B — authenticated record inclusion proof

- Generate a Merkle inclusion path for one validator record using the existing sorted record-leaf order and node/leaf hash domains.
- Include the operations and conflicts roots so the verifier can reconstruct the complete Witness AppHash, not only the record subtree.
- Verify proof index/total/path shape, record key/commitment, expected record fields, reconstructed records root, and complete app hash.
- Reject malformed sibling paths, wrong index/count, altered roots, missing record, wrong identity, stale challenge sequence, and any record not in schema version 2.

Acceptance: Go tests cover one-leaf, odd/even tree widths, multiple records, tampering at each proof layer, and old schema compatibility.

### Card C — read-only ABCI query

- Implement only the experimental `/v1/witness/record` query path.
- Query data is exactly a 32-byte validator public key.
- Return a bounded JSON proof and the exact application-state height.
- Serve only the current committed height (or height 0 meaning latest); reject historical/unavailable heights and unknown paths.
- Keep snapshots and state transfer disabled.

Acceptance: ABCI tests show the returned proof verifies against the store AppHash and that query errors never return partial state.

### Card D — Node.js verifier bridge

- Add a strict Node.js verifier for the record inclusion proof with byte-for-byte Go reference vectors.
- Combine the record proof with `verifyCometBFTLightBlockUpdate` using an out-of-band trusted light block and explicit trust threshold, trusting period, clock drift, and current time.
- Verify the proof's AppHash equals the light block header AppHash and the proof's state height equals `header.height - 1`.
- Bind the resulting record to the startup gate's expected signer instance, owner epoch, journal generation/digest, and nonce.

Acceptance: Node tests reject altered light blocks, invalid trust roots, invalid membership paths, stale challenge, wrong owner, and wrong journal digest. The production gate remains fail-closed without a pinned trust root.

### Card E — integration and threat review

- Add a disposable multi-process/four-node test that commits a challenge, retrieves a query proof, and verifies it through the Node light client.
- Test restart/WAL replay, one/two witness replica outages, stale proofs, delayed responses, and a state transition after challenge.
- Document that a valid proof establishes state at a committed height; it does not fence an exportable old private key or replace the explicit signer handoff procedure.
- Obtain independent review before any Testnet use with real keys.

Acceptance: exact-head Go tests/vet/race, Node full suite, light-client verifier workflow, and security review. No deployment authorization is implied.
