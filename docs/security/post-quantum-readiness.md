# SmartNode Post-Quantum Cryptography Readiness

**Status:** design-only proposal; no runtime activation  
**Stage C:** implemented and vector-verified in [pqc-ml-dsa-65-runtime.md](pqc-ml-dsa-65-runtime.md); activation stages D to F remain open.  
**Branch:** `work/pqc-readiness-architecture`  
**Base:** `main` at `01ef71a36001275e879b660eb71e324ea99424f0`

## 1. Goal

Prepare SmartNode for a staged migration to standardized post-quantum cryptography (PQC), without changing current Testnet/Mainnet consensus, Genesis, wallet formats, block formats, or validator identities in this phase.

The target is quantum-resistant authentication and key establishment using standardized algorithms, with explicit versioning, measurable costs, rollback planning, and no silent downgrade.

## 2. Repository facts established

- Root `package.json` is ESM, requires Node.js `>=20`, runs tests with `node --test --test-concurrency=1 tests/*.test.js`, and currently has no PQC dependency.
- `chain/crypto.js` implements consensus and transaction Ed25519 signing/verification using WebCrypto; `signValidatorMessage` validates the returned Ed25519 signature against the validator public key.
- `chain/core.js` embeds the chain ID and operation context in current proposal/vote messages and verifies legacy Ed25519 evidence.
- `node/tls.js` pins validator TLS certificate SPKI fingerprints and restricts transport to TLS 1.3. Its setup helper invokes the system OpenSSL CLI to create Ed25519 TLS identities.
- The repository's declared Node minimum does not pin the Node-linked OpenSSL version. Therefore, availability of an OpenSSL PQ algorithm cannot be inferred from `engines.node >=20`.
- The current code has no PQC key type, signature type, KEM abstraction, PQC key serialization, or migration activation mechanism.

These facts mean a PQC implementation must be isolated behind an explicit adapter and tested against the actual Node/OpenSSL runtime matrix. Do not replace WebCrypto Ed25519 or assume that a system OpenSSL provider is automatically available inside Node.

## 3. Standards and candidate algorithms

Use the final NIST standards as the source of algorithm definitions:

- **ML-DSA (FIPS 204):** primary candidate for transaction, validator, proposal, vote, and other digital signatures.
- **SLH-DSA (FIPS 205):** independent hash-based signature family for research and possible high-assurance/backup profiles; benchmark its substantially different size/performance trade-offs before selection.
- **ML-KEM (FIPS 203):** key encapsulation for establishing shared secrets on supported secure channels. It is not a signature algorithm and must not be used to authenticate transactions or consensus votes.

Parameter sets such as ML-DSA-65/87 and ML-KEM-768/1024 remain candidates, not final protocol choices. The highest parameter set is not automatically the best network profile: measure signature/key/ciphertext sizes, CPU time, memory, network propagation, block growth, and validator deadline impact before choosing.

## 4. Compatibility and safety invariants

1. Existing Ed25519 transactions, keys, addresses, blocks, evidence, and network messages remain valid under the current rules.
2. No change to `main`, Genesis, Testnet, Mainnet, consensus parameters, chain IDs, block limits, token economics, or state-root activation in this design phase.
3. New cryptographic objects carry an explicit algorithm identifier, parameter-set identifier, protocol version, and canonical encoding. Never infer an algorithm from key or signature length.
4. All signatures bind the same canonical, domain-separated message, including chain ID, operation type, protocol version, and relevant height/round/nonce context.
5. No automatic fallback from a failed PQC/hybrid verification to legacy Ed25519 verification.
6. A future hybrid signature must define its security combiner normatively. The conservative migration candidate is **AND verification**: both the legacy and PQC signatures must validate over the same canonical message. This is a design candidate, not activated behavior.
7. Old and new formats may coexist only under explicit, deterministic activation rules. Nodes must reject unknown algorithms and malformed encodings.
8. Private keys must never be serialized into ordinary logs, request traces, snapshots, or the node process when a remote/HSM signer is selected.
9. The current Remote Validator Signer protocol work must gain explicit algorithm negotiation and signature-length handling in a separate reviewed change before PQC validator signing is wired.
10. QRNG and QKD are optional infrastructure integrations, not runtime dependencies. The network must remain secure and operable without quantum hardware.

## 5. Proposed architecture

Introduce a small cryptographic provider boundary rather than scattering algorithm-specific logic across consensus and wallet code.

Conceptual interfaces (not implementation yet):

- `SignatureProvider`: algorithm ID, parameter set, public-key validation, key import/export policy, sign(canonicalMessage), verify(publicKey, canonicalMessage, signature).
- `KemProvider`: algorithm ID, parameter set, encapsulate(publicKey), decapsulate(secretKey, ciphertext). Keep this outside transaction/consensus signature APIs.
- `HybridSignatureProvider`: explicit legacy + PQC providers; both signatures cover one versioned canonical payload; verification policy is fixed by protocol version.
- `RandomnessProvider`: platform CSPRNG as mandatory baseline; optional QRNG input may be mixed through a reviewed conditioning design. Raw QRNG output is never trusted directly.
- `RemoteSignerAdapter`: algorithm-aware request/response envelope, exact request correlation, durable anti-equivocation, fail-closed timeout behavior, and no local-key fallback.

Potential integration seams:
- Wallet transaction signing and address/key metadata.
- Consensus proposal/vote signing and evidence verification.
- Validator remote signer request/response envelopes.
- TLS 1.3 transport key establishment, separately from application-level transaction signatures.
- Versioned key storage and recovery tooling.

## 6. Library and runtime policy

- First inspect the exact Node.js and linked OpenSSL versions in CI and supported deployment environments.
- Prefer a maintained implementation of the final NIST standard with documented constant-time behavior, test vectors, supported platforms, and security review.
- OpenSSL 3.5+ native PQC support may be evaluated where the actual Node runtime exposes the required API. Do not assume a system `openssl` CLI provider is available to Node's WebCrypto.
- Open Quantum Safe `liboqs` is useful for prototyping, test-vector comparison, and benchmarking. Treat it as an experimental evaluation backend unless a specific version/algorithm/platform has been independently qualified for production. It introduces native build and deployment complexity, so it must not be added to the production dependency graph casually.
- Do not implement ML-DSA, ML-KEM, or SLH-DSA primitives from scratch in SmartNode.
- Pin exact library versions and verify upstream advisories, licenses, supported parameter sets, and reproducible builds before any dependency is accepted.

## 7. Staged delivery plan

### Stage A — Readiness and threat-model documentation (this PR)
- Record current cryptographic call sites and compatibility invariants.
- Define algorithm roles and candidate parameter sets.
- Define the provider boundary and staged rollout gates.
- No runtime code, dependencies, key format changes, or network activation.

### Stage B — Runtime and library feasibility spike
- Record Node and linked OpenSSL versions for CI and target node environments.
- Build an isolated benchmark/test harness outside consensus runtime.
- Compare at least one maintained implementation of ML-DSA, ML-KEM, and SLH-DSA.
- Capture deterministic vectors, malformed-input behavior, memory, CPU, and serialized sizes.
- No consensus or wallet integration.

### Stage C — Provider adapter and test vectors
- Add algorithm-tagged provider interfaces and known-answer tests behind an opt-in test-only path.
- Test invalid keys, invalid signatures, truncation, malformed encodings, cross-algorithm confusion, and downgrade attempts.
- Keep legacy Ed25519 behavior unchanged.

### Stage D — Wallet and transaction format prototype
- Prototype versioned hybrid transaction signatures on a separate test harness.
- Verify canonical message binding, chain separation, replay resistance, and explicit algorithm handling.
- Measure serialized transaction/block overhead and mempool impact.
- Do not activate on existing networks.

### Stage E — Validator signer and consensus prototype
- Extend the remote signer protocol with algorithm IDs and bounded signature envelopes.
- Integrate durable anti-equivocation before any PQC validator signature can be used.
- Test restart, timeout, duplicate request, conflicting request, signer identity mismatch, and multi-host behavior.
- Require independent security review.

### Stage F — Isolated testnet and migration governance
- Define explicit chain upgrade/activation rules, key enrollment, recovery, revocation, and downgrade prevention.
- Run long-duration mixed-version tests and network partitions.
- Obtain independent cryptographic and consensus audits.
- Require explicit owner approval before any network activation.

## 8. Acceptance gates

This readiness proposal is complete only when:
- the current Ed25519 path is documented and remains unchanged;
- the supported Node/OpenSSL matrix is measured rather than assumed;
- candidate implementations have reproducible test-vector and benchmark evidence;
- all new formats are versioned and reject unknown algorithms;
- compatibility and downgrade tests pass;
- transaction/block growth and validator timing are quantified;
- key custody, recovery, rotation, revocation, and signer anti-equivocation are reviewed;
- independent cryptographic review has no unresolved critical/high findings;
- a separately approved network upgrade plan exists.

## 9. Explicit non-goals

This proposal does not claim that SmartNode is quantum-proof today. It does not create a new cryptographic primitive, activate QRNG/QKD, replace Ed25519, change Genesis, alter consensus, change wallet addresses, modify EVM behavior, or enable PQC signatures on Testnet/Mainnet.

## 10. Primary references

- NIST FIPS 203 — ML-KEM: https://csrc.nist.gov/pubs/fips/203/final
- NIST FIPS 204 — ML-DSA: https://csrc.nist.gov/pubs/fips/204/final
- NIST FIPS 205 — SLH-DSA: https://csrc.nist.gov/pubs/fips/205/final
- Open Quantum Safe liboqs: https://github.com/open-quantum-safe/liboqs
- Open Quantum Safe OpenSSL provider: https://github.com/open-quantum-safe/oqs-provider
