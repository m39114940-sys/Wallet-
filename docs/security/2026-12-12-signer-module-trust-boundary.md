# Signer dynamic-module trust boundary — 2026-12-12

## Finding

The signer CLI dynamically imports two executable trust-boundary modules supplied by deployment configuration:

- the validator signing provider (--provider-module), when external key custody is selected;
- the startup reconciliation provider (--startup-reconciliation-module), which decides whether the signer may open its HTTPS listener.

Previously, the CLI checked only that the final pathname was a regular non-symlink file before importing it. That did not constrain writable parent directories or ownership, so another local account with directory write access could potentially replace a module between the metadata check and Node's later file-based import.

## Change

node/trusted-module-path.js now validates the complete absolute path before import:

- every component must be a real directory, except the final component which must be a regular file;
- symbolic links are rejected in every path component;
- each component must be owned by root or the effective signer UID;
- group/world-writable components are rejected, with the narrow exception of root-owned sticky directories (for example /tmp) whose sticky bit prevents other UIDs from replacing entries they do not own;
- the final file is opened with O_NOFOLLOW, then checked by descriptor identity against the prior metadata observation;
- platforms without POSIX effective-UID and O_NOFOLLOW support fail closed.

Both dynamic imports in node/signer-cli.js now use this guard. Regression tests cover private module acceptance, writable parent rejection, final-file symlink rejection, parent-directory symlink rejection, and writable final-file rejection.

## Threat boundary

This is a local deployment-path hardening measure, not content-addressed module verification. It protects against replacement by a different local UID when the directory chain follows the stated ownership and permission policy. It does not protect against root, a malicious process running as the signer UID, compromise of the deployment pipeline, malicious dependencies imported by the module, or an attacker who can alter the module before deployment. Production deployment must install these modules under a root-owned or signer-owned, non-group/world-writable directory and pin/review the deployment artifact through the operator's trusted release process.

This does not create a production Witness provider, validate a Witness quorum certificate by itself, or solve signer-journal rollback/freshness. The existing startup reconciliation contract still delegates cryptographic proof verification to the trusted provider adapter. Do not treat this change as production signer approval.


## Independent Witness validator-set pin

The startup reconciliation provider contract now also requires
`readTrustedWitnessValidatorSet({ chainId, validator, genesisHash })`.
It must return exactly:

- `version: 1`
- the configured `chainId`
- `source: "out-of-band-pinned"`
- `validFromHeight` (positive integer)
- `validatorSetHash` (lowercase SHA-256 hex)

The reconciliation gate checks that the Witness proof uses this exact validator-set
hash and is not older than the pin's activation height before calling the provider's
quorum-certificate verifier. The trust pin must come from deployment-controlled
configuration independent of the proof being verified; echoing a hash supplied by
the proof, chain peer, or untrusted endpoint violates the contract.

This is deliberately a static trust pin. Validator-set transitions are not supported
by this addition. Operators must not silently rotate the pin or infer a new set from
an untrusted proof; a separately reviewed, authenticated transition mechanism is
still required. Test fixtures use synthetic pins and signatures and do not establish
a production Witness adapter.
