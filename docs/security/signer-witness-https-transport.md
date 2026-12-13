# External signer witness HTTPS transport

**Status:** TLS 1.3 mTLS server transport implemented as a provider-neutral adapter. The production backend, separate deployment, independent trust root, operator approval ceremony, and signer integration remain unimplemented.

Implementation: `node/signer-witness-https.js`. The transport accepts an existing `createSignerWitnessService()` instance and exposes the three documented endpoints:
- `POST /v1/witness/read`
- `POST /v1/witness/enroll`
- `POST /v1/witness/advance`

## Transport guarantees

- TLS 1.3 only, with mandatory client-certificate authentication against explicitly supplied CA trust anchors.
- Client fingerprint is derived from the verified TLS socket certificate. No HTTP header or request-body identity can override it.
- Strict JSON parsing rejects duplicate object keys.
- Request bytes, response bytes, headers, and request/response time are bounded.
- Unknown routes, wrong methods, and non-JSON content types fail closed.
- Service errors map to stable HTTP status classes; backend details are not exposed.
- The transport does not provide a backend, persistent audit log, freshness signature, or distributed linearizability.

## Verification

`tests/signer-witness-https.test.js` exercises actual local TLS 1.3 mTLS connections for read, first enrollment, generation/digest CAS, exact retry, conflicting CAS, anonymous-client rejection, request-size rejection, duplicate-key rejection, and unknown-route rejection. Its backend and operator approval callback are test fixtures only.

## Production boundary

This transport MUST NOT be exposed to the network or treated as production anti-rollback protection until all of the following are supplied and independently reviewed:
1. A durable, linearizable backend with failover and restore guarantees outside the signer rollback domain.
2. An independent trust root and signed/fresh witness responses or an equivalent authenticated freshness proof.
3. A real operator enrollment/revocation and dual-control ceremony.
4. Signer journal write-order integration and crash/ambiguous-outcome recovery.
5. Node startup reconciliation across chain replay, node safety journal, signer history, and witness state.
6. Ownership transfer and key-custody fencing for replacement signer instances.
7. Backup/restore, monitoring, incident response, retention, and independent security review.

The in-memory backend used in tests is deliberately not deployable. This adapter does not change Genesis, consensus, validator membership, key algorithms, economics, or Mainnet activation.
