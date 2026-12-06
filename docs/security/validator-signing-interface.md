# Validator signing interface (initial boundary)

## Purpose

Consensus signing must not require the networking/node process to possess an exportable
validator private key. This change introduces a narrow asynchronous signer contract while
preserving the existing encrypted-keyfile path.

## Contract

A validator signer supplied to `Consensus` has:

- `publicKey`: the 32-byte Ed25519 public key encoded as 64 hexadecimal characters.
- `sign(message)`: an asynchronous function that returns the Ed25519 signature as 128
  hexadecimal characters.

The callback receives the exact existing consensus preimage string. The consensus layer
checks the returned signature against `publicKey` before publishing it. An unavailable,
malformed, or wrong-identity signer fails closed; no proposal or vote is broadcast with an
unverified signature.

For compatibility, the existing `{ publicKey, privateKeyDer }` shape remains accepted and
is adapted internally. Existing encrypted keyfiles and CLI behavior are unchanged.

## Security boundaries and limitations

- This is an interface boundary, not an HSM, OS-keystore, or remote-signer implementation.
- The callback runs in-process today. A future adapter may call a separately protected signer,
  but must authenticate that channel, bind requests to chain/height/round/type/target, apply
  timeouts, and fail closed.
- The local adapter still exposes decrypted private-key material to the node process.
- TLS private keys remain separate from consensus signing keys.
- Existing durable anti-equivocation journal behavior remains mandatory and unchanged.
- Key rotation, revocation, recovery, backup, operator authentication, signer availability
  policy, and independent security review remain open production requirements.

## Non-goals

No consensus rules, Genesis fields, validator membership, chain IDs, network configuration,
StateRoot activation, or Testnet/Mainnet settings are changed.

## Verification scope

Unit tests cover external signing without a private-key field on the signer object, legacy
compatibility, signer unavailability, malformed output, wrong-key output, and message binding.
These tests do not establish production HSM/remote-signer readiness.
