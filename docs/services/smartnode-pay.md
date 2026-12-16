# SmartNode Pay — Protocol Design

**Status:** Proposed only. No live payments, bank integration, custody, or consensus changes are implemented.

## Purpose and boundary
SmartNode Pay is an optional integration and settlement layer. It does not make SNN a member of Visa, Mastercard, SWIFT, or any domestic payment rail. Access requires independent licensed/accredited institutions, issuer/acquirer or processor relationships, jurisdictional approvals, and compliance controls.

## Roles
Payer, merchant, issuer/account provider, acquirer/processor, independent gateway, and settlement observer. Gateways are replaceable and must not be a mandatory central service.

## PaymentIntent
Versioned fields: networkId, intentId, merchantId, amountMinor, currencyOrAsset, createdAt, expiresAt, idempotencyKey, callbackKeyId, and policyHash. Amounts are integer minor units; floating point is forbidden. PII and cardholder authentication secrets are excluded.

## State machine
CREATED → AUTH_PENDING → AUTHORIZED or DECLINED → SETTLEMENT_PENDING → SETTLED or SETTLEMENT_FAILED. REFUND_PENDING → PARTIALLY_REFUNDED / REFUNDED; DISPUTED and REVERSED are separately represented. EXPIRED and UNKNOWN are explicit terminal or reconciliation states as appropriate. A timeout is never interpreted as success.

## Invariants
- Idempotency is scoped to authenticated merchant identity and retained for a defined replay window.
- Each state transition is authenticated, ordered, and auditable.
- Authorization, SNN transaction finality, and external-rail settlement are separate facts.
- Refunds reference the original intent and cannot exceed remaining refundable value.
- Webhooks have event IDs, sequence numbers, expiry, signatures, and replay protection.
- FX quotes bind provider, quote ID, rate, timestamp, expiry, and signed evidence.
- External I/O is asynchronous, bounded, cancellable, and never blocks consensus.

## Integration
Provide adapters for ISO 8583, ISO 20022, REST/JSON, signed webhooks, and FIX only where required. These are edge adapters, not consensus message types. Use TLS 1.3 or later approved transport and mutual authentication for privileged endpoints.

## Compliance and risk
Gateway operators must address licensing, KYC/AML, sanctions, consumer protection, privacy, PCI DSS scope, and local rail rules. The protocol does not provide compliance by itself. Design for fraud controls, limits, reconciliation, chargebacks, reversals, audit trails, gateway compromise, and settlement mismatch.

## Release gates
Schema review, threat model, idempotency and replay tests, gateway simulator, multi-gateway failover, settlement reconciliation, legal review per jurisdiction, external security review, and explicit owner approval. No fee split, custody model, accepted currency, or live rail is approved here.