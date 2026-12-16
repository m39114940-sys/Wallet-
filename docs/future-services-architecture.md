# SmartNode Future Services Architecture

**Status:** Proposed architecture only — not implemented, activated, or approved for production.
**Scope:** SmartNode Pay, DataShield, decentralized storage, Secure Compute, service economics, interoperability, privacy, and release gates.
**Compatibility rule:** This document does not authorize changes to Genesis, consensus, active PoW, validator selection, token issuance, fees, or Mainnet/Testnet behavior.

## 1. Goals and non-goals

### Goals
- Define optional, independently deployable services that use SNN for settlement or service accounting.
- Allow independent institutions and operators to connect without requiring a SmartNode-operated website, central database, or mandatory gateway.
- Protect user data with client-side encryption and user-controlled keys.
- Support auditable, bounded service accounting and verifiable storage obligations.
- Keep failures in payment, storage, or compute services from halting the SNN ledger and consensus.

### Non-goals
- This specification does not make banks accept SNN automatically or confer Visa/Mastercard network membership.
- It does not claim global regulatory approval, PCI DSS compliance, production-grade storage proofs, or post-quantum network security.
- It does not authorize real-money custody, token issuance, reward payments, or protocol activation.
- It does not promise zero overhead: encryption, redundancy, networking, and proofs consume time, bandwidth, storage, and energy.

## 2. Layered architecture and trust boundaries

The proposed logical modules are:
1. **SmartNode Core:** existing chain, consensus, SNN ledger, validator and peer security.
2. **SmartNode Pay:** payment intent, authorization, settlement adapter, refunds, disputes, and institutional API.
3. **DataShield Client:** local encryption, file manifests, key derivation, recovery, and client-side verification.
4. **Decentralized Storage:** chunk placement, replication/erasure coding, storage commitments, challenge/response, repair, retrieval.
5. **Secure Compute:** optional MPC, homomorphic, or confidential-computing task adapters.
6. **SNN Service Accounting:** metering records and bounded service-budget settlement, subject to later owner approval.

Each service has a versioned protocol and explicit trust boundary. No Pay, storage, or compute operator receives consensus authority merely by providing that service. No service may block the Core's consensus event loop while waiting for external I/O.

## 3. SmartNode Pay

### 3.1 Roles
- **Payer / customer:** authorizes a payment using a wallet or an institution's existing authentication flow.
- **Merchant:** creates a payment intent and receives signed status updates.
- **Issuer / account provider:** controls the customer's bank or payment account.
- **Acquirer / payment processor:** connects merchants to payment rails.
- **Independent gateway:** translates between SmartNode Pay messages and a local or international payment rail.
- **Settlement observer:** verifies settlement evidence; it does not custody funds by default.

Gateways are independent and replaceable. The protocol must not assume a single official gateway.

### 3.2 Protocol adapters
- ISO 8583 for card-network message environments where a licensed/accredited participant provides access.
- ISO 20022 for supported bank and financial-institution messages.
- REST/JSON APIs and signed webhooks for application integration.
- FIX only where a participating institution's use case requires it.
- TLS 1.3 or a later approved secure transport, with mutual authentication for privileged institutional endpoints.

These are adapters at the integration boundary, not new consensus message types.

### 3.3 Payment lifecycle
1. Create a unique, expiring PaymentIntent with chain/network identifier, merchant, amount, asset, currency, expiry, and idempotency key.
2. Authenticate the calling institution and verify its scoped capability.
3. Obtain customer authorization through the institution or wallet; never treat a gateway's unsigned assertion as customer consent.
4. Route to an explicitly selected settlement rail.
5. Record the rail's authorization and settlement states separately from SNN transaction finality.
6. Emit signed, replay-resistant status events.
7. Support reversal, refund, dispute, timeout, and reconciliation as distinct state transitions.

A card authorization is not the same as final settlement. A successful SNN transaction is not proof that a bank transfer or card settlement completed. The data model must preserve these separate state machines.

### 3.4 Required invariants
- Idempotency keys are unique within the authenticated merchant scope and retained for a defined replay window.
- Amounts use integer minor units and explicit currency/asset identifiers; no floating-point money arithmetic.
- Every status transition is authenticated, ordered, and auditable.
- Timeouts become an explicit unknown/pending state, not an automatic success or duplicate charge.
- Refunds and reversals reference the original payment and cannot exceed the remaining refundable amount.
- Exchange rates include provider identity, quote ID, timestamp, expiry, and signed evidence; no implicit oracle is trusted.
- Sensitive cardholder authentication data must not be stored on-chain or in general SmartNode logs.

### 3.5 Compliance boundary
A protocol does not replace licenses, issuer/acquirer relationships, KYC/AML obligations, sanctions screening, consumer-protection rules, data-protection laws, PCI DSS scope, or local payment-rail requirements. Each gateway and institution is responsible for the legal permissions applicable to its role and jurisdictions. The project must obtain qualified legal and security review before any live payment pilot.

## 4. DataShield: client-side encryption and key ownership

### 4.1 Data flow
1. The user's client validates file type, size, and selected retention policy.
2. The client generates a fresh random data-encryption key (DEK) using a cryptographically secure random source.
3. The client encrypts content before upload using a reviewed AEAD construction, initially AES-256-GCM or XChaCha20-Poly1305.
4. Keys are derived/wrapped with a versioned KDF/key-wrapping design (HKDF for derivation; password KDF parameters must be reviewed and calibrated for the target device).
5. The client creates a manifest containing protocol version, object ID, encrypted chunk hashes, chunk sizes, coding parameters, retention terms, and integrity commitments. It must not contain plaintext keys.
6. Encrypted chunks are distributed to independent storage operators.
7. The client verifies retrieval and decryption locally.

### 4.2 Key rules
- The user controls the DEK and recovery material. Storage providers, validators, and SmartNode Core never receive plaintext keys.
- Never put DEKs, password material, recovery phrases, or plaintext sensitive metadata on-chain.
- Separate keys by object and purpose; use authenticated context binding (network, object ID, chunk index, schema version).
- Define rotation, revocation, device migration, backup, recovery, and loss procedures before implementation.
- A lost key may make data unrecoverable. Recovery must be an explicit user-controlled design, not a hidden provider backdoor.
- Key management must account for compromised endpoints and plaintext in process memory; encryption at rest does not protect an already compromised device.

### 4.3 Supported content
The protocol can carry arbitrary byte streams, including documents, images, video, archives, database exports, server backups, and application data. It does not need to parse the content. Applications may provide optional client-side previews or format-specific validation, but the storage layer sees ciphertext only.

Encryption preserves the original plaintext after correct decryption, but ciphertext adds authentication metadata and may change file size. Chunking, replication, and erasure coding add further storage and bandwidth overhead.

### 4.4 Metadata privacy
Content encryption alone does not hide object size, upload time, retrieval timing, access frequency, network identity, or storage placement. The design must minimize public metadata, avoid putting user identifiers in public manifests, use opaque object identifiers, and assess traffic-analysis risks. Padding, batching, private retrieval, and relays are optional future mitigations with measurable cost.

## 5. Decentralized storage protocol

### 5.1 Storage contract
A storage contract is a signed, versioned agreement containing:
- opaque object and manifest identifiers;
- ciphertext byte count and coding parameters;
- retention start/end and grace period;
- required redundancy or erasure-code threshold;
- price schedule and payment asset;
- challenge frequency and response deadline;
- retrieval, repair, early deletion, and expiry rules.

### 5.2 Placement and durability
- Select operators from a verifiable, diversity-aware candidate set; avoid selecting all replicas from one operator, region, network, or administrative domain where evidence is available.
- Distinguish replica count from independent-operator count. Multiple keys controlled by one entity do not establish independence.
- Use replication for simplicity or erasure coding for storage efficiency, with parameters chosen by explicit durability and repair analysis.
- Require end-to-end client verification of retrieved chunk hashes and authenticated decryption.
- Repair missing/corrupt chunks from verified surviving data before the redundancy threshold is breached.

### 5.3 Proofs and limitations
A challenge/response proof must be bound to the storage contract, epoch, object commitment, challenge nonce, and operator identity. It must be unpredictable enough to prevent precomputed responses and must be verified against canonical contract state. A proof of possession at one instant is not automatically proof of continuous availability, geographic independence, or future retrievability. Production proof construction requires cryptographic review and adversarial testing; do not invent a custom proof primitive.

### 5.4 Expiry and deletion
At expiry, provide a defined grace period for renewal or retrieval. After that, providers may delete ciphertext according to the contract. Public ledgers should record only the minimum state needed to resolve payment and contract status; they should not publish file names or sensitive descriptions.

## 6. Usage pricing and service accounting

A candidate storage quote may be modeled as:

cost = encrypted_bytes × duration × redundancy_factor × market_rate + egress + retrieval + proof_cost

This is a pricing model, not an approved fee formula. Quotes must disclose units, currency/asset, duration, included bandwidth, redundancy, taxes where applicable, and expiry. Metering must use deterministic integer arithmetic and signed receipts. Providers must not be paid solely for self-reported bytes or unverifiable uptime.

Any future SNN allocation among providers, verifiers, reserve, treasury, or burn requires a separately approved economic specification. No issuance, fee split, minimum stake, slashing amount, reserve allocation, or reward schedule is approved by this document. Do not mint or transfer SNN based on this proposal.

## 7. Secure Compute

Secure Compute is optional and separate from storage and consensus. Each task must declare input ownership, algorithm, output disclosure, execution model, cost ceiling, timeout, and verification method.

Candidate technologies:
- **MPC:** multiple parties jointly compute without exposing each party's input to the others; communication and collusion assumptions must be explicit.
- **Homomorphic encryption:** compute selected functions over ciphertext; performance and supported operations are constrained.
- **Confidential computing:** execute in hardware-backed isolated environments; requires attestation verification, firmware/update policy, side-channel assessment, and hardware trust assumptions.

No single technology protects every workload. The platform must reject tasks whose security assumptions or output leakage are not documented.

## 8. Operator classes and decentralization

Keep service roles separate:
- consensus validators;
- PoW miners;
- mobile participation/witness clients;
- storage providers;
- payment gateways;
- secure-compute providers.

A phone may perform lightweight availability, witness, or client duties when OS constraints permit; it must not be represented as a full high-throughput miner or always-on storage server without measured device evidence. Android background execution is controlled by the operating system. A legitimate continuous service generally requires a visible foreground service where applicable, user consent, battery/thermal limits, and honest uptime reporting.

Operator reputation must be evidence-based and must not substitute for cryptographic verification. Stake alone does not prove independence or honesty. Sybil resistance needs a reviewed identity/economic model and must not rely on one central identity provider.

## 9. Security and privacy threat model

Threats to test include:
- malicious or colluding storage providers withholding, corrupting, or falsely claiming data;
- Sybil identities and operator concentration;
- replay, equivocation, stale contracts, and chain reorganizations;
- malicious manifests, oversized chunks, parser bombs, and resource exhaustion;
- key theft, weak passwords, nonce reuse, rollback, and insecure recovery;
- metadata correlation, traffic analysis, and unauthorized retrieval;
- payment double execution, gateway compromise, forged webhooks, FX manipulation, and settlement mismatch;
- compute-provider tampering, malicious outputs, side channels, and attestation compromise;
- service outages, partitions, churn, clock skew, and failed repairs.

Required controls include strict versioned schemas, data-only input validation, domain-separated signatures, bounded resource use, replay-safe identifiers, authenticated transport, independent client verification, append-only audit evidence, safe key lifecycle, rate limits, and fail-closed behavior.

## 10. Integration boundaries with SmartNode Core

- No service-specific network traffic may block consensus or chain mutation queues.
- No service provider may alter validator weight, proposer selection, fork choice, or block validity.
- Core records only minimal commitments or settlement references when a future approved protocol requires them.
- Service state must be versioned and replayable; off-chain state must not be treated as consensus truth without a deterministic verification contract.
- All external I/O is asynchronous, bounded, cancellable, and isolated.
- Protocol upgrades require explicit version negotiation, compatibility tests, migration plan, and owner approval.
- No changes to Genesis, active PoW, Hybrid PoW+PoS, fees, issuance, or Mainnet/Testnet activation are authorized here.

## 11. Proposed API families (not implemented)

- pay/v1/intents, pay/v1/authorizations, pay/v1/settlements, pay/v1/refunds, pay/v1/disputes
- storage/v1/contracts, storage/v1/manifests, storage/v1/challenges, storage/v1/retrieval, storage/v1/repair
- datashield/v1/envelopes, datashield/v1/key-wrapping, datashield/v1/recovery
- compute/v1/tasks, compute/v1/attestations, compute/v1/results
- Signed webhook envelopes with event ID, sequence, expiry, network ID, and replay protection.

Exact schemas, authentication profiles, error codes, canonical serialization, and compatibility rules must be specified before code is written.

## 12. Verification and release gates

### Design gate
- Threat model, privacy review, data-flow diagrams, trust boundaries, and protocol schemas reviewed.
- Economic model and legal roles explicitly approved where applicable.

### Prototype gate
- Deterministic unit tests and fuzzing for all parsers and state machines.
- Cryptographic test vectors and independent implementation cross-checks.
- Simulated multi-operator partitions, churn, collusion, replay, reorg, and provider failure.
- Resource caps and benchmark data on representative low-end Android devices and servers.

### Testnet gate
- Explicitly approved non-consensus integration plan.
- No real funds or sensitive production data.
- Independent operators and monitoring; recovery and incident drills.
- External security review and documented unresolved risks.

### Production gate
- Independent security audit and remediation.
- Legal/regulatory review for each payment jurisdiction and role.
- Verified storage durability/retrieval service levels and key recovery procedures.
- Approved economics, operator diversity, upgrade governance, and operational response.
- Explicit owner approval for every protocol activation.

## 13. Work breakdown

1. Publish versioned Pay message schemas and state machine.
2. Specify DataShield envelope, key lifecycle, and recovery threat model.
3. Specify storage manifest, coding, placement, proof, repair, and expiry.
4. Specify service metering, signed receipts, and economic constraints without activation.
5. Specify secure-compute task profiles and attestation policies.
6. Build isolated prototypes and test vectors, without Core integration.
7. Run adversarial multi-process and multi-operator simulations.
8. Conduct independent cryptographic, security, privacy, and legal reviews.
9. Only then consider separately approved Testnet integration.

## 14. Explicit open decisions

The following remain undecided and must not be inferred:
- accepted payment assets, supported currencies, FX providers, and target jurisdictions;
- custodial versus non-custodial payment responsibilities;
- storage replication/erasure parameters, service-level targets, and pricing market;
- challenge protocol and cryptographic proof construction;
- retention grace period and deletion semantics;
- recovery model and supported key-management hardware;
- compute workloads and allowed disclosure;
- provider stake, slashing, rewards, reserves, fees, and burn;
- any on-chain commitment format or activation schedule.

**Readiness statement:** This document is a future architecture proposal only. It is not evidence that SmartNode Pay, DataShield, decentralized storage, or Secure Compute has been implemented or is production-ready.
