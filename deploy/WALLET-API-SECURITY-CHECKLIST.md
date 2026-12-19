# Testnet wallet API deployment security checklist

**Scope:** the browser wallet and `/wallet-api/v1` listener on Testnet only. This is an operator checklist, not a production certification. It does not authorize Mainnet, real funds, bank/card rails, or external payment processing.

## 1. Network exposure

- Start the node wallet API only on its documented loopback binding (`127.0.0.1`); do not publish port `8545` directly.
- Confirm the listener is loopback-only:

  ```sh
  ss -ltnp | grep ':8545'
  ```

  Expected local address: `127.0.0.1:8545`. Treat `0.0.0.0:8545`, `[::]:8545`, or a public interface as a release blocker.
- Firewall the node so only the reverse proxy can reach the listener. The proxy and node should run on the same host unless a separately reviewed private transport is deployed.
- Publish the wallet over HTTPS only. Keep certificate renewal enabled and verify renewal before relying on HSTS.

## 2. Reverse-proxy allowlist

- Forward only `/wallet-api/v1/*` to the wallet API. Serve static wallet assets separately.
- Do not forward peer, consensus, mining, JSON-RPC, administrative, or treasury endpoints through this virtual host.
- Keep the request-body limit at or below the API's 8 KiB limit.
- Preserve the same-origin design: no wildcard CORS headers, no permissive origin reflection, and no cross-origin credential sharing.
- Configure per-client rate limits at the proxy. The node listener sees the proxy as its remote peer and its own limiter is a global backstop, not a per-browser identity control.
- Retain restrictive browser headers from `deploy/Caddyfile.example`: CSP with `connect-src 'self'`, `frame-ancestors 'none'`, `nosniff`, and a restrictive Permissions Policy.

## 3. Wallet and key handling

- Verify the connected node reports the expected Testnet chain ID before sending any transaction.
- Never place validator private keys, treasury keys, API secrets, or signing-service credentials in browser assets, HTML, JavaScript bundles, or browser storage.
- The browser wallet's user key is not a validator key. Do not reuse validator or treasury keys as wallet keys.
- Do not enable withdrawals, arbitrary message signing, contract administration, peer management, or treasury operations on this API.
- Do not advertise this deployment as supporting real funds, Mainnet, Visa, Mastercard, or bank settlement.

## 4. Logging and operations

- Do not log request bodies, signed transaction payloads, authorization material, or private key material.
- Monitor proxy and node availability, HTTP 4xx/5xx rates, 413/429 responses, connection saturation, disk health, and node storage-fault alerts.
- Keep the operating system, Node.js runtime, reverse proxy, and locked project dependencies patched.
- Run the node under a dedicated unprivileged service account with access only to its data directory and required TLS material.
- Back up node data and configuration securely; test restore procedures. A backup is not a substitute for consensus or signer anti-rollback protection.
- Define an operator response for suspected key compromise, host compromise, unexpected chain ID, and persistent storage faults. Stop transaction submission while investigating.

## 5. Minimal deployment verification

Run these checks against the public HTTPS origin after deployment:

```sh
# Read-only status should return JSON and no permissive CORS header.
curl -i https://wallet.example.com/wallet-api/v1/status

# Peer and administrative routes must not be proxied by the wallet host.
curl -i https://wallet.example.com/blocks
curl -i https://wallet.example.com/consensus

# Cross-origin JSON preflight must not be granted.
curl -i -X OPTIONS https://wallet.example.com/wallet-api/v1/tx \
  -H 'Origin: https://attacker.example' \
  -H 'Access-Control-Request-Method: POST' \
  -H 'Access-Control-Request-Headers: content-type'
```

Expected: status is available only for the intended Testnet node; unrelated node routes are not found; cross-origin preflight receives no permissive CORS grant. Also verify from an external host that TCP port 8545 is not reachable.

Do not use a real private key or valuable funds for smoke tests. Use disposable Testnet accounts.

## Release gate

A deployment is **not** production-ready merely because these checks pass. Before any real-value use, the project still needs production key custody, independent security review, incident-response and disaster-recovery exercises, sustained adversarial network testing, and separately approved protocol/economic changes.
