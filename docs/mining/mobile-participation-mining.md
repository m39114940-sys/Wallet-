# Mobile Participation Mining (MPM) — inactive protocol prototype

Status: **design + isolated verification primitive only**. This is not active consensus,
not a production mining mode, and not an approved token-reward schedule.

## Goal

Allow resource-constrained phones to contribute bounded work to SNN without a central
website, account service, coordinator, or custodial application. MPM complements and
does not replace Hybrid PoW + PoS:

- PoW remains responsible for proof-of-work block production.
- PoS validators remain responsible for consensus votes and finality.
- MPM peers provide additional P2P reachability and independently witnessed liveness.
  Data-availability sampling is a later extension requiring a separate proof protocol.

An MPM participant does not gain validator power, block-finality power, or a right to
create tokens merely by staying online.

## Prototype files

- node/mobile-participation-contract.js: bounded challenge creation and response
  verification using the chain's signature verifier and canonical stake-state lookup.
- node/mobile-participation-scheduling.js: deterministic witness sampling from a
  caller-supplied finalized seed, challenge construction that commits to that seed,
  plus capped reward-share calculation.
- tests/mobile-participation-contract.test.js and
  tests/mobile-participation-scheduling.test.js: challenge, replay, witness, selection,
  and reward-accounting tests using test-only signature verifiers.
- The module is deliberately not imported by node/node.js, chain/core.js, active
  consensus, mining transport, Genesis, Testnet, or Mainnet.

## Challenge and witness flow

1. A challenge binds chain ID, epoch, issue/expiry times, a 256-bit nonce, the
   256-bit peer-selection seed, and a bounded sample of 3–7 peer identities.
2. The challenge ID is SHA-256 over a domain-separated, fixed-order encoding that
   includes the selection seed and selected peer list.
3. The participant signs a response bound to the challenge and its witness identities.
4. At least ceil(2N/3) selected peers independently sign witness statements.
5. The verifier requires a trusted chain adapter to validate the sample against the
   finalized seed and canonical epoch candidate registry, then checks expected chain,
   time window, challenge digest, node signature, witness signatures, duplicate
   identities, self-witness exclusion, and caller-provided minimum stake.
6. A verifier-local set rejects a repeated challenge within that verifier instance.

The verifier accepts a cryptographic witness quorum, not proof that a phone is a unique
human or physical device. The local replay set is not a global replay barrier. Production
requires consensus-committed epoch/nullifier accounting or another distributed,
reorg-safe replay mechanism.

## Critical security limits

- **Sybil resistance:** stake raises attack cost but does not prove independent ownership.
  Do not count raw device IDs, IP addresses, uptime claims, or self-reported work as
  independent security weight. A single owner may control many keys and devices.
- **Witness collusion:** witnesses can collude or share keys. Production peer sampling
  needs verifiable randomness, anti-concentration limits, network diversity, and
  adversarial simulation. The scheduling helper deterministically ranks a candidate
  snapshot from a supplied seed; the challenge commits to that seed, and verification
  requires a trusted adapter to recompute the sample from the canonical registry. The
  helper does not create or prove unbiased randomness. A consensus-finalized,
  unpredictable, bias-resistant seed and canonical registry are mandatory.
- **No device attestation dependency:** hardware attestation may be an optional signal,
  never a mandatory central gate. It is not universally available and can be spoofed
  or privacy-invasive.
- **Mobile background limits:** Android may suspend background work. Missing a
  challenge is ordinary unavailability, not proof of fraud and not a slashing event.
- **Battery/thermal safety:** production client must use OS-supported scheduling,
  strict CPU/network/storage budgets, thermal and battery cutoffs, and user-visible
  opt-in. It must never evade OS power controls.
- **Data availability:** peer witnesses do not prove that full block data is available.
  Sampling needs erasure coding, unpredictable sample assignment, proof verification,
  and an explicit availability threshold before influencing safety.
- **Economics:** no reward amount, emission, validator share, or slash rule is set here.
  The helper calculates deterministic capped shares from verified contribution points;
  it does not mint, transfer, or mutate the ledger. Production accounting must source
  a capped epoch budget from an approved issuance/fee policy and resist Sybil splitting.
- **Privacy:** avoid stable device fingerprints and unnecessary location/contacts data.
  Use protocol keys and rotating network identifiers where compatible with discovery.

## Resource profile targets (not benchmarked)

These are design goals, not verified guarantees:
- small bounded metadata cache; no full chain state or EVM database on a phone;
- bounded challenge frequency and response payload;
- event-driven work rather than continuous hashing;
- low CPU duty cycle, strict network quotas, and automatic thermal/battery pause;
- optional relay mode with backpressure and peer limits.

A weak Android device should be allowed to be an intermittently available light peer.
The protocol must not require a permanently awake phone, because mobile operating
systems and real connectivity do not guarantee that.

## Required production gates

1. Integrate a consensus-finalized, verifiable challenge/peer-selection seed (e.g.
   correctly integrated VRF with bias resistance) and canonical epoch snapshots. The
   current helper only performs deterministic ranking from a supplied seed.
2. Define identity registration, stake lock/unlock, key rotation, recovery, and
   reorg-safe nullifiers without a central identity provider.
3. Implement persistent, consensus-aware anti-replay across independent nodes.
4. Define objective relay/data-sampling duties with proofs that cannot be fabricated
   by self-reporting; test withholding and witness collusion.
5. Connect the capped reward-share calculator to verified ledger contribution records
   and an approved budget, with consensus-level double-claim prevention. No minting or
   slashing is implemented by this prototype; both require explicit owner approval.
6. Add multi-process, multi-peer, restart, partition, reorg, and Sybil simulation tests.
7. Benchmark real low-end Android devices for CPU, RAM, storage, network, battery,
   thermal behavior, and background suspension.
8. Obtain independent security review before activation.

## Compatibility and activation

This branch is a prototype only. It intentionally does not modify active PoW/PoS,
the V1 or V2 mining paths, Genesis parameters, chain state, reward issuance, or any
Mainnet/Testnet activation rule. Merge and protocol activation are separate decisions.
