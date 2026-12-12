# Peer response ingress hardening — 2026-12-12

## Scope

This change hardens the JSON response boundary in `node/tls.js` for validator-to-validator HTTPS requests. It does not change TLS negotiation, peer identity pinning, request routing, consensus rules, or the wire schema for valid JSON messages.

## Previous behavior

After the TLS 1.3 handshake and SPKI pin check, `peerRequest` decoded the response through Node's UTF-8 string stream and passed it to `JSON.parse`.

That left two parser-differential cases at a trust boundary:

1. Invalid UTF-8 could be silently replaced during string decoding before JSON parsing.
2. Duplicate JSON object keys were accepted with last-key-wins behavior. Different implementations can disagree about which value is authoritative.

## Implemented change

- Count response bytes directly from Buffer chunks and enforce the existing 8,000,000-byte ceiling before decoding.
- Decode the complete bounded response with fatal UTF-8 handling while preserving a leading BOM so the JSON parser rejects it. Invalid byte sequences fail with `INVALID_UTF8`.
- Parse with the repository's duplicate-key-aware strict JSON parser.
- Reject duplicate keys, including distinct escape spellings that decode to the same key, with `DUPLICATE_JSON_KEY`.
- Preserve a separate `BAD_JSON` failure for malformed JSON.
- Keep the existing empty-response behavior (`body: null`) and preserve the peer fingerprint in successful results.

## Regression coverage added

- Nested duplicate key with an escaped-equivalent spelling is rejected.
- Invalid UTF-8 response bytes are rejected instead of replaced.
- A UTF-8 BOM prefix is rejected rather than silently stripped.
- Existing response-size, TLS pin, mTLS, and TLS-version tests remain in the same suite.

## Validation status

The source and tests are committed to the working branch. They have not yet been executed locally in this environment. A successful exact-head GitHub Actions run is required before treating this change as verified. The change does not establish peer authorization beyond existing pinning, certificate revocation, distributed Witness trust, or production readiness.

## Safety boundary

No changes were made to Mainnet, Genesis, validator membership or quorum, consensus activation, token economics, EVM/PQC activation, or real signing keys. Keep the integration PR Draft until exact-head CI and independent security review pass.
