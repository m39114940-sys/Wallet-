# Remote signer startup reconciliation provider v1

**Status:** executable gate contract and CLI integration; no production Witness quorum adapter is supplied.
**Scope:** prevent the standalone signer HTTPS listener from opening until local signer history, replay-verified chain state, node safety state, and a nonce-bound Witness quorum proof have been reconciled.
**Safety:** this does not approve production signing, automatic failover, Mainnet, or PR #185 merge.

## Runtime behavior

`node/signer-cli.js` now requires `--startup-reconciliation-module`. It:

1. validates the module path as a regular, non-symlink file;
2. creates/loads the local signer journal;
3. creates the adapter;
4. runs `reconcileSignerStartup()`;
5. opens the HTTPS listener only if the result is `status: "reconciled"` and `signingAllowed: true`;
6. closes the journal and adapters if any step fails.

There is no bypass flag. Missing, incomplete, stale, conflicting, or unverifiable input must stop startup.

## Adapter contract

The module must export:

```js
export async function createStartupReconciliationProvider({
  chainId,
  validator,
  genesis,
  dataDir,
  journal,
}) {
  return {
    async readChainReplay({ challenge, chainId, validator }) {
      // Return a complete, independently replay-verified chain snapshot.
    },
    async readNodeSafety({ challenge, chainId, validator }) {
      // Return a complete node safety snapshot, including current signing intents.
    },
    async readWitnessProof(expected) {
      // Return a nonce-bound quorum proof binding every expected digest and tip.
    },
    async verifyWitnessProof(proof, expected, trustedWitnessSet, antiRollbackState) {
      // Verify actual quorum signatures against this independently read trust pin.
      // Require trustedWitnessSet.source === "out-of-band-pinned" and bind its
      // chainId, validatorSetHash, and validFromHeight to the verified proof.
      // The proof's own validator-set hash is never a trust root.
      // Also bind proof.signerGeneration and proof.signerDigest to the independently
      // read antiRollbackState generation, journalDigest, validator identity,
      // signer instance, enrolled status, and committed sequence.
      // The orchestrator re-reads both trust inputs before authorizing startup.
      // This must not be an unconditional true or a local receipt-hash check.
    },
    async readCurrent({ challenge, expected }) {
      // Re-read chain and node snapshots after proof verification.
    },
    async close() {},
  };
}
```

### Required chain snapshot

- `available: true`, `complete: true`;
- `identity: { chainId, validator }`;
- monotonic `generation`, source `digest`, and `recordsDigest`;
- `genesisHash` equal to SHA-256 of canonical supplied Genesis;
- `tipHeight`, `tipHash`, and `hashAtCommittedHeight`;
- `records`: normalized committed signer records with `tuple`, canonical `message`, `status: "signed"`, and Ed25519 `signature`.

The adapter must derive these records from the actual replay-verified chain and certificates, not from an untrusted cache or the signer journal itself.

### Required node safety snapshot

- `available: true`, `complete: true`;
- `identity: { chainId, validator }`;
- monotonic `generation`, source `digest`, and `recordsDigest`;
- current `height`, `committedHeight`, and `committedHash`;
- `records`: normalized durable proposal/vote intents, each with `tuple`, canonical `message`, and `status` (`intent` or `signed`).

The adapter must read the actual durable node safety journal and preserve the distinction between an intent and a completed signature. It must not invent missing history or silently initialize a missing journal.

### Normalized record shape

```js
{
  tuple: "chainId|validatorPublicKey|height|round|operation",
  message: "canonical SNN proposal or vote preimage",
  status: "intent" // or "signed"
  // signature: lowercase 128-hex Ed25519 signature, required when signed
}
```

The gate reads the local signer journal directly, verifies its complete paginated history, validates every preimage and request ID, verifies every stored signature, and compares node/chain records against that history. Chain records must match a signed local record; node intents must match the same tuple and message. The signer journal may contain additional valid records from an interrupted response or an abandoned round; those records remain durable anti-equivocation evidence and are not discarded.

Each source's `recordsDigest` is SHA-256 over JSON of the tuple-sorted arrays `[tuple, message, status, signature-or-null]`. Its `digest` must commit to the full source snapshot, including identity, generation, records digest, and source-specific tip/safety fields.

### Required Witness proof fields

The proof must bind all fields in the `expected` object passed to `readWitnessProof`, including:

- random per-startup challenge;
- chain ID, validator key, and canonical Genesis hash;
- chain generation/digest/records digest and chain tip;
- node safety generation/digest/records digest and committed marker;
- local signer journal digest, records digest, and record count.

It must additionally include:

- monotonic `signerGeneration`;
- Witness commit height and application hash;
- hash of the pinned Witness validator-set version;
- a quorum certificate whose signatures are verified by `verifyWitnessProof`.

The verifier must enforce the selected Witness BFT quorum rule, signature validity, membership version, application hash, chain/validator binding, and freshness of the challenge. The current architecture's proposed 3-of-4 group is not itself an implemented proof verifier. Do not accept a TLS response, HTTP 200, local SHA-256 receipt ID, or a Boolean asserted by an untrusted remote service as a quorum certificate.

## Acceptance behavior

The gate rejects:

- missing adapter methods or unavailable/incomplete sources;
- wrong chain, validator, or Genesis;
- chain tip behind the durable committed marker or mismatched committed hash;
- malformed or duplicate records, invalid preimages, invalid signatures, or mismatched records digests;
- chain or node safety records not represented by the local signer history;
- stale/mismatched challenge or a Witness proof not binding all snapshot digests;
- failed quorum verification;
- chain/node snapshot changes during reconciliation;
- signer journal changes between initial collection and final re-read.

The gate returns a startup receipt only after all checks pass. The HTTPS server is created/listened after this result.

## Test scope and production gap

`tests/signer-startup-reconciliation.test.js` exercises the decision logic and fail-closed cases. `tests/signer-cli-integration.test.js` uses an explicitly test-only deterministic provider to exercise listener ordering and signer restart behavior. That test provider does **not** implement a Witness quorum and must never be used with real keys.

No production adapter currently supplies authenticated chain/node snapshot extraction plus independent Witness quorum proof verification. Therefore the new CLI gate is an integration barrier and contract, not evidence that production signer startup is ready. A real adapter, trusted Witness validator-set bootstrap, distributed quorum, rollback anchor, and independent security review remain release blockers.


## Trust-pin handoff into the verifier — 2026-12-12

The executable orchestrator now calls `verifyWitnessProof(proof, expected, trustedWitnessSet)`. The third argument is the exact out-of-band trust-pin object returned by `readTrustedWitnessValidatorSet`, and the orchestrator still re-reads and compares that pin after verification.

This closes an interface omission: the verifier is explicitly given the trust-pin metadata whose hash the proof must match. It does **not** make an arbitrary provider trustworthy and does not implement signature verification, a persisted LightBlock trust store, validator-set transitions, or external anti-rollback. The provider module remains a trusted deployment component that must be content-pinned and independently reviewed. The unit test proves argument propagation only; it is not cryptographic evidence.


## Independent signer anti-rollback witness — required startup gate

The executable startup gate now requires
`readSignerAntiRollbackWitness({ chainId, validator, signerDigest })`.
The provider must use the separately administered Witness client/backend, not a file
or database in the signer journal's backup/rollback domain. It must return the exact
enrolled state schema defined by `node/signer-anti-rollback-witness.js`.

The gate requires the returned validator identity to match, status to be
`enrolled`, sequence to equal generation plus one, and both the witness generation
and journal digest to match the signed startup proof and the complete local signer
history. It reads the state again at the end of reconciliation and fails closed if
any field changes.

This is a mandatory adapter contract, not a deployed service. The repository still
does not include an independently operated Witness server, durable linearizable
backend, authenticated deployment configuration for the active signer instance,
or integration tests against such a service. Unit fixtures only test orchestration.
