# SmartNode Server and Mobile Device Onboarding v1

**Status:** preparatory architecture contract; not an implementation or launch approval.  
**Target:** prepare SmartNode to accept server-operated nodes and ordinary Android/iOS clients from the first public Testnet release without conflating their trust or consensus roles.

## 1. Goals

- Accept public wallet/mobile traffic through a deliberately separate client-facing HTTPS boundary.
- Allow independently operated servers to run Relay/full-node services and, only after separate approval, validator or Witness services.
- Keep phones useful when intermittently connected, battery constrained, or behind carrier NAT.
- Preserve the existing peer trust model: learning an address never grants trust, validator status, Witness authority, or permission to sync consensus state.
- Keep current Genesis, consensus thresholds, validator roster, economics, EVM/PQC activation, and signing rules unchanged.

## 2. Device roles

| Role | Typical device | Permitted responsibilities | Forbidden by default |
|---|---|---|---|
| Wallet client | Android/iOS phone, browser | Create/hold user wallet keys, request status/balance, submit signed transactions, verify responses | Peer admission, block production, validator/Witness votes |
| Light client (future) | Phone or low-resource computer | Verify compact headers/proofs against independently trusted validator-set data | Treating an unverified gateway response as finality |
| Relay/full node | Independently operated server or capable desktop | Store and validate blocks, serve bounded read APIs, relay transactions/blocks | Validator votes without explicit validator enrollment |
| Validator | Dedicated operator-controlled server | Participate in consensus only with Genesis/approved validator membership and protected keys | Enrollment by ordinary mobile registration |
| Witness operator | Independently administered server | Participate in a separately specified Witness quorum | Trusting a single host/process as a distributed quorum |

A device's declared role is a request/capability hint, never proof of authority. Consensus and Witness permissions must come from authenticated, versioned authorization state—not a client-supplied `role` field.

## 3. Separate two network planes

### A. Peer plane (server-to-server)

Keep the existing node peer protocol and its security properties:

- HTTPS with mutual TLS 1.3 and configured certificate pins.
- Ed25519 challenge-response bound to chain ID and verifier identity.
- Operator trust-list admission; discovered peer URLs remain candidates until authenticated and explicitly trusted.
- Relay nodes have no validator key and cannot vote.
- Never add mobile clients to the peer book merely because they register or submit a transaction.

The current `node/handshake.js`, `node/peerbook.js`, and `node/node.js` implement parts of this server peer plane. Do not weaken them to make phones connect.

### B. Public client plane (wallet/mobile-to-gateway)

Add a distinct HTTPS client API at a gateway or explicitly enabled public listener:

- Server-authenticated HTTPS with a publicly trusted certificate; ordinary phones must not need a self-signed certificate pin or a client TLS certificate.
- Client identity is not a consensus identity. Wallet transaction authorization remains the transaction's cryptographic signature.
- Read-only requests are rate-limited and bounded by response size, pagination, and timeout.
- Transaction submission accepts signed transactions only; it never receives a user's private key, seed phrase, or wallet password.
- The gateway forwards validated requests into the node's existing transaction/RPC path and returns a clear accepted/rejected result. HTTP acceptance must not be described as block finality.
- CORS is restrictive for browser clients; native apps use HTTPS normally. CORS is not authentication.
- Apply per-IP and per-route quotas, global concurrency/body limits, abuse controls, and operational metrics. Do not rely on client-provided device IDs as a security boundary.

The public client API must not expose peer enrollment, validator key operations, Witness enrollment/advance/recovery, arbitrary filesystem access, or unrestricted administrative RPC.

## 4. Versioned discovery and compatibility

Before a client uses optional features, it should be able to discover a bounded capability document containing at least:

- protocol/API version and supported versions;
- chain ID and network identifier;
- node software version;
- supported read and transaction-submission capabilities;
- maximum request and response sizes;
- pagination limits and rate-limit guidance;
- current chain height and tip hash, clearly marked as a gateway-reported observation.

Unknown mandatory fields or unsupported major versions must fail closed. Capability discovery is informational; it does not establish that the gateway is honest or that a response is finalized.

Do not reuse the current peer `/identity` challenge as public wallet registration. Mobile clients should not need a long-lived node identity merely to read a balance or broadcast a signed transaction.

## 5. Mobile client behavior

- Outbound HTTPS only; do not require inbound ports, static IP addresses, or public reachability.
- Treat connectivity as intermittent. Use bounded retries with exponential backoff and jitter; never spin in the background.
- Queue only already-signed transactions, with explicit pending/confirmed/failed states and safe duplicate submission semantics.
- Persist the transaction ID and exact signed payload needed for retry; never silently create a new nonce or alter a signed payload during retry.
- Fetch status/balance on demand or with conservative foreground refresh. Respect Android background execution and battery restrictions.
- Keep private keys and recovery material on the device; never upload them to a gateway.
- Make clear that local wallet storage is not a network backup. Provide encrypted user-controlled backup and recovery before real funds.
- Do not claim trustless verification until a mobile light-client verifier validates block/commit proofs and validator-set transitions against an independently trusted checkpoint.

## 6. Server onboarding

A server operator should be able to choose one explicit mode:

1. **Public gateway / API:** serves bounded client requests; no peer or consensus authority by default.
2. **Relay:** uses the existing node identity, TLS identity, trust configuration, and chain data; stores and relays validated chain data without validator keys.
3. **Validator:** requires the existing explicit validator enrollment/Genesis authorization and production key custody gates. A public signup form must never create validator authority.
4. **Witness:** unavailable for production until the replicated backend, independent trust roots, validator-set transition verification, signer-side proof verification, anti-rollback, and independent operator quorum are implemented and reviewed.

Each operator has separate keys and data directories per role. Never reuse a wallet key as a node, validator, or Witness key.

## 7. Trust and finality rules

- A single gateway response is not an independent proof of balance, chain tip, or finality.
- Until a light client is implemented, wallet UI must label gateway-derived data as provider-reported and may compare multiple configured gateways.
- A future light client must verify the consensus commit certificate, validator-set transitions, chain ID, height linkage, trusting period/checkpoint policy, and proof freshness. It must reject stale or wrong-chain responses.
- Witness quorum claims require independently operated infrastructure and independently administered trust roots. Four local processes on one machine are test topology, not independent operators.
- A mobile app's number of installs or devices does not count as independent consensus voting power.

## 8. Required implementation sequence

### Phase A — API boundary and contract
- [x] Specify public client routes and schemas separately from peer routes.
- [x] Add an explicit, opt-in CLI configuration for the separate HTTPS listener; it remains disabled unless the complete key/certificate/port option set is supplied.
- [x] Bind the client listener to loopback by default; public exposure requires an explicit host override and should normally be through a hardened reverse proxy.
- [x] Add capability/version endpoint and strict request validation.
- [x] Keep administrative, peer-enrollment, validator, Witness, block-injection, and arbitrary RPC routes outside the public client plane.
- [ ] Complete end-to-end CLI startup/shutdown and reverse-proxy deployment tests.

### Phase B — tests and gateway hardening
- Test anonymous read access only where intended, malformed/oversized requests, rate limits, pagination bounds, CORS, timeouts, duplicate signed transaction retries, and route isolation.
- Prove public client requests cannot enter peer admission or consensus voting paths.
- Test gateway failure, restart, and duplicate submissions without changing transaction meaning.
- Add operational logging that excludes secrets, private keys, recovery phrases, and full sensitive payloads.

### Phase C — mobile integration
- Implement a mobile-compatible client using the public API; do not embed validator or Witness credentials.
- Test Android background/foreground transitions, captive portals, offline queues, clock skew, app restart, low storage, and interrupted uploads.
- Show gateway-reported versus cryptographically verified data distinctly.

### Phase D — light-client verification
- Integrate a maintained light-client verifier into the client or a separately audited component.
- Pin/bootstrap trust through an explicit checkpoint and verify validator-set transitions and fresh commit proofs.
- Add adversarial tests for forged, stale, replayed, wrong-chain, and conflicting gateway responses.

### Phase E — independent server/Witness operations
- Test multiple separately administered hosts, networks, credentials, backups, and failure domains.
- Run partition/heal, operator outage, key rotation/revocation, restore-to-new-host, and anti-rollback drills.
- Keep production Witness disabled until the independent quorum and signer verification gates pass.

## 9. Acceptance criteria

This onboarding contract is ready for implementation only when:

- Public client API and peer protocol are separate in routing, authentication, authorization, and tests.
- A phone can query and submit a signed transaction over ordinary HTTPS without a node certificate or inbound port.
- A phone cannot become a validator or Witness by setting a request field or registering an account.
- A Relay can join through the existing operator trust process without acquiring validator authority.
- Public API exposure is disabled by default and explicitly configured.
- All public routes have bounded inputs, outputs, timeouts, concurrency, and rate limits.
- Gateway-reported data is not mislabeled as cryptographically verified finality.
- No changes to Genesis, consensus thresholds, validator roster, economics, or production Witness activation are included in this work.

## 10. Current repository status (2026-12-12)

The repository has a server peer protocol, Relay mode, and node read/RPC routes. The README states that the browser wallet is local and does not automatically connect to a node. The existing peer path requires mutual TLS and operator trust admission.

The isolated API factory in `node/client-api.js` has focused tests in `tests/client-api.test.js` and is now wired into `node/cli.js` as an opt-in second HTTPS listener. It exposes only capabilities, gateway-reported status, SNN balance reads, and submission of an already-signed SNN transaction. It requires a separate HTTPS key/certificate, has bounded request bodies, exact HTTPS-origin CORS allowlisting, and bounded per-IP read/submit rate buckets. It does not expose peer, validator, Witness, block, or arbitrary RPC routes. The listener is disabled unless `--client-api-port`, `--client-api-key`, and `--client-api-cert` are all supplied; its bind host defaults to `127.0.0.1`.

**Important limitation:** the CLI integration and tests have not yet been executed locally or confirmed by CI at this revision. This is not a production-ready internet gateway: certificate issuance/renewal, reverse-proxy configuration, proxy-level rate limiting, observability, end-to-end startup/shutdown/restart tests, and mobile integration remain. Do not bind publicly until those controls are deployed and reviewed.

## 11. Browser wallet connection

The browser wallet now includes an explicit Relay connection panel. The operator supplies the HTTPS origin (for example, https://relay.example:9443); the client validates API version 1 and requires the exact snn-testnet chain ID before switching to network mode. The wallet reads both the confirmed account balance/nonce and the Relay's pending mempool account balance/next nonce. The latter allows sequential submissions without reusing a confirmed nonce or spending the same confirmed funds twice. The wallet submits transactions signed locally in the browser. The passphrase, decrypted private key, and signing key are never sent to the Relay.

The client distinguishes:
- **Transaction status:** `GET /client/v1/transactions/:txId` reports `pending` when present in the current mempool, `confirmed` when found in a committed SNN block, or `unknown` otherwise. A confirmed response includes block height/hash and public transfer fields only. Committed transaction lookups use the node-maintained transaction index rather than rescanning the full chain per request; the index is rebuilt during startup replay and chain adoption, and extended on each committed block. A missing transaction is not proof of rejection; mempool contents can be lost on restart, and chain adoption can change observations. Confirmation depth is not finality.
- **Gateway-reported balance/status:** confirmed and pending account views are Relay responses, not trustless light-client proofs. Pending balance reflects the node's current mempool shadow state and can change if pending transactions are removed.
- **Transaction accepted/known:** accepted into or already present in the node's mempool; it is not block confirmation or finality.
- **Transaction history:** not yet exposed by this bounded API, so the browser does not fabricate network history.

The client uses HTTPS only, rejects endpoint paths and credentials, disables fetch credentials and caching, and requires the browser to validate the server certificate normally. The site's Content Security Policy permits HTTPS connections so the user can explicitly select a Relay; deployments should additionally use a restrictive connect-src allowlist when the set of Relay origins is fixed. The Relay must allow the wallet site's exact HTTPS origin via repeated --client-api-origin options. Do not use wildcard CORS.

This browser integration is an opt-in Testnet feature. The local demo ledger and local test faucet remain available when disconnected. Do not treat the local faucet balance as network funds. No private key is uploaded.

## 12. Example opt-in Relay configuration

The client API can be enabled on a Relay with a separate HTTPS key and certificate:

```sh
node node/cli.js --mode relay --port 8001 --data ./data/relay --genesis ./net/genesis.json \\
  --identity ./net/relay-identity.json --trust ./net/trust.json \\
  --client-api-port 9443 --client-api-key ./net/client-api.key --client-api-cert ./net/client-api.crt
```

This binds the wallet API to `127.0.0.1:9443` by default. Put a hardened reverse proxy with a publicly trusted certificate in front of it; apply connection limits, request-rate limits, DDoS protection, and logging redaction at that boundary. If a browser wallet is used, pass one or more exact HTTPS origins using repeated `--client-api-origin https://wallet.example` options. Do not add wildcard origins. Use `--client-api-host` only when the operator intentionally needs a different bind address and has configured network/firewall controls.

## 13. Security boundary

This document is a design/acceptance contract only. It does not authorize a public listener, mobile release, validator enrollment, Witness activation, Mainnet launch, or real-fund use. Implement each phase in a separate reviewed change with focused tests and exact-head CI evidence.
