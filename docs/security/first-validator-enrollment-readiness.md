# First validator enrollment and pre-launch readiness

**Status: design/runbook proposal only. Not an approved consensus or Genesis change.**
**Scope:** preparing the first validator identities for a new SmartNode network that has not launched.
**Non-goal:** migrating an existing validator set, recovering live user funds, or authorizing Mainnet launch.

## 1. Starting assumption

Before launch there are no production validators, live validator keys, user wallets holding network funds, or authoritative Mainnet history unless and until an independently verifiable launch record says otherwise. Repository fixtures, local keys, test validators, simulated balances, and CI tests are not evidence of live participants.

This changes the operational problem: the first validator set must be created through a controlled genesis/bootstrap ceremony. There is no reason to run a V1-to-V2 migration for nonexistent production validators. However, the durable anti-equivocation and signer protections remain launch requirements.

## 2. Separate environments

- **Local development:** disposable keys and state; never reuse these keys for public Testnet or Mainnet.
- **Public Testnet:** independently generated test identities and valueless test assets; resets must be explicitly documented as testnet resets.
- **Mainnet:** separate keys, chain ID, genesis, validator-set authorization, custody, and launch approval. No Testnet key or state is promoted into Mainnet.
- A wallet key is not automatically a validator key. User wallet custody and validator consensus signing are separate roles and key domains.

## 3. First-validator enrollment ceremony

A future approved ceremony should perform these steps in order:

1. **Freeze the network specification.** Record the exact chain ID, protocol/software release, consensus parameters, validator identity format, genesis format, and network environment. Any unresolved consensus or economic decision blocks Mainnet genesis.
2. **Approve the initial validator roster.** Define who is authorized to propose each validator identity, the required approvals, the validator-set size and weights, and the source of truth for the roster. Do not infer a roster from whoever happens to run a node.
3. **Generate keys independently.** Each operator generates a fresh consensus key on its own controlled host or approved signer. Never share private keys between operators, reuse development keys, or generate all production validator keys on one ordinary workstation.
4. **Verify proof of possession.** Each operator signs a domain-separated enrollment challenge binding the network/chain ID, validator public key, protocol version, and enrollment context. Verify the proof before accepting the public key. The exact challenge format must be specified by an approved protocol version before implementation.
5. **Validate operational independence.** Confirm distinct operator control, host/security boundaries, network reachability, time synchronization, monitoring, backup/recovery policy, and incident contacts. Multiple processes controlled by one operator are not independent validators.
6. **Initialize safety state before signing.** Create a fresh V2 node safety journal and durable signer state bound to the exact chain ID and validator public key. Verify private data directory protections and fail-closed behavior. Do not permit signing if journal initialization, fsync, identity binding, or signer reconciliation fails.
7. **Build and verify genesis deterministically.** Encode the approved validator roster and weights exactly once. Every participant independently computes and compares the genesis hash and critical consensus/economic parameters. Any mismatch aborts launch.
8. **Conduct a coordinated dry run.** Start from empty state on separate machines, verify that every node derives the same genesis and validator set, exercise restart and signer-unavailable behavior, and confirm that no validator can sign conflicting messages for the same consensus tuple.
9. **Authorize activation.** Mainnet signing begins only after explicit launch approval, release artifact verification, independent security review, and a published activation procedure. Testnet success alone is insufficient.

## 4. Required identity and safety invariants

- A validator identity is bound to one chain ID and one consensus public key.
- The node must verify signer identity and every returned signature before gossip.
- A durable intent must be committed before requesting a signature; unknown signing outcomes are never treated as proof that no signature occurred.
- Retries use the exact same request/envelope and target for the same (chain, validator, height, round, operation) tuple.
- A missing, corrupt, stale, mismatched, or unreconciled safety journal blocks signing. There is no automatic reset or empty-journal fallback.
- Validator key material is never copied into wallet accounts, TLS identities, or another validator's custody domain.
- Initial roster changes after genesis require an explicitly specified, authorized validator-set transition. Editing a local config file is not a membership change.

## 5. Pre-launch blockers that this document does not solve

The following remain separate engineering and approval gates:

- Production signer implementation and custody integration (HSM/OS keystore or separately protected remote signer), including authentication, key lifecycle, rotation, revocation, backup, and recovery.
- Approved first-genesis/initial-validator roster format and deterministic ceremony tooling.
- Protocol-defined journal/checkpoint retention and anti-rollback design. Until approved, do not prune safety records; storage exhaustion must stop signing.
- Multi-machine restart, crash, timeout, duplicate-request, and signer-reconciliation exercises.
- Independent consensus/security review, including validator-set/quorum assumptions and network partition behavior.
- Final Testnet operational runbook and separate Mainnet launch authorization.
- Any unresolved economic, fee, treasury, distribution, or EVM activation decision that affects genesis or consensus.

## 6. Explicitly not authorized

This proposal does not authorize or implement:
- a Mainnet genesis, token distribution, live funds, or public launch;
- a validator-set size, weight, quorum, or consensus threshold change;
- automatic validator enrollment, key rotation, V1 journal conversion, or journal deletion;
- a new signing protocol, message preimage, challenge format, or on-chain governance transition;
- a production remote signer, HSM integration, or journal pruning/checkpoint implementation.

## 7. Decision rule

Treat first enrollment as a controlled genesis ceremony, not a migration. Keep development, Testnet, and Mainnet identities isolated. Do not enable a validator to sign until its chain identity, roster authorization, fresh durable safety state, signer identity, and launch environment have all been independently verified. If any of those facts is unknown, fail closed and do not start signing.
