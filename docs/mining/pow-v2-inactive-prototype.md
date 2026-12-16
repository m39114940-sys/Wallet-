# Inactive PoW v2 prototype

Status: opt-in primitive and tests only. This module is not connected to block validation, mining jobs, consensus, Genesis, Testnet, or Mainnet.

## Scope

`chain/pow-v2.js` implements a separate, versioned work commitment. It binds the PoW preimage to:

- chain ID, PoW version, and header schema version;
- height, parent hash, and timestamp;
- SNN transaction Merkle root and evidence root;
- EVM transaction commitment and state root (explicit `null` when absent);
- the target supplied by the caller, which a future consensus integration must derive locally.

The commitment uses the domain `SNN-POW-HEADER-v2`. The nonce is kept outside the header commitment as the search variable and is bound to that commitment under `SNN-POW-WORK-v2`. The work function uses double SHA-256.

## API

- `powHeaderCommitmentV2(header)`: validates the exact v2 header shape and returns its commitment.
- `powWorkHashV2(header, nonce)`: hashes the committed header with a nonce.
- `validateWorkV2(header, expectedTarget, chainId, nonce)`: verifies chain identity, exact locally supplied target, and proof threshold.
- `mineV2(header, { startNonce, maxAttempts })`: bounded synchronous reference miner for tests and offline vectors.

All hash fields are exactly 64 lowercase hexadecimal characters. Optional EVM/state commitments use exactly one absent representation: `null`. Unknown, missing, accessor, malformed, or unsupported version fields fail closed.

## Deliberate integration boundary

This prototype does not infer the EVM commitment from raw transactions, normalize evidence, calculate the state root, or derive difficulty. Those operations must be performed by the consensus block builder/validator and passed in as independently derived values. The current external mining-job contract remains V1 and does not accept this envelope.

Do not use this API to validate production blocks until:
1. canonical EVM commitment derivation and evidence ordering are implemented in the shared block pipeline;
2. the state root is computed from the exact candidate transition, not miner input;
3. target derivation and version selection are enforced by local chain history;
4. mining jobs and submission verification carry/reconstruct the full envelope;
5. independent nodes replay identical bytes across sync, restart, and reorg;
6. a deterministic activation mechanism and legacy compatibility plan are approved;
7. independent security review and explicit owner approval are complete.

No existing V1 code or active consensus behavior is changed by this prototype.
