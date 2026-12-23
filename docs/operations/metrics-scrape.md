# Metrics scrape endpoint

`node/metrics-endpoint.js` exposes the Prometheus metrics from `node/metrics.js` on a loopback-only HTTP listener.

## Port and bind

- `createMetricsEndpoint({ node, token, host = "127.0.0.1", port = 0 })`.
- The listener binds only to loopback addresses (`127.0.0.1`, `localhost`, `::1`). Any other `host` makes the call throw.
- `port = 0` asks the operating system for a free port; read the bound port from the returned endpoint (`endpoint.port` or `endpoint.server.address().port`).
- `close()` stops the server.

## Scrape authentication

`GET /metrics` requires `Authorization: Bearer <token>` with the exact token passed to the factory. A missing or wrong token returns `401` with no body. Any other path returns `404`.

## Example

```bash
curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:$PORT/metrics
```

## Bind warning

Do not bind this endpoint to a public or non-loopback address. It has no TLS and no per-client authorization beyond the shared scrape token. Keep it on loopback and reach it through a local scraper or a reverse proxy you control.
