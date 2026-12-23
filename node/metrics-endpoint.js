// Loopback-only HTTP endpoint that exposes Prometheus metrics with scrape authentication.
// Binding to any non-loopback address is refused: metrics are meant for a local scraper.
import http from "node:http";
import { renderMetrics } from "./metrics.js";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "::ffff:127.0.0.1"]);

export function isLoopbackHost(host) {
  return typeof host === "string" && LOOPBACK_HOSTS.has(host);
}

export function createMetricsEndpoint({ node, token, host = "127.0.0.1", port = 0 } = {}) {
  if (!isLoopbackHost(host)) {
    throw new Error("metrics endpoint must bind to a loopback address");
  }
  if (typeof token !== "string" || token.length === 0) {
    throw new Error("metrics scrape token is required");
  }

  const server = http.createServer((req, res) => {
    let url;
    try { url = new URL(req.url, "http://localhost"); } catch { url = null; }
    const pathname = url ? url.pathname : "";

    if (req.method === "GET" && pathname === "/metrics") {
      const auth = req.headers && req.headers.authorization;
      if (auth !== `Bearer ${token}`) {
        res.writeHead(401, { "content-type": "text/plain; charset=utf-8", "content-length": "0" });
        res.end();
        return;
      }
      const body = renderMetrics(node);
      const buf = Buffer.from(body, "utf8");
      res.writeHead(200, {
        "content-type": "text/plain; version=0.0.4; charset=utf-8",
        "content-length": String(buf.length),
      });
      res.end(buf);
      return;
    }

    res.writeHead(404, { "content-type": "text/plain; charset=utf-8", "content-length": "0" });
    res.end();
  });

  const ready = new Promise((resolve, reject) => {
    server.listen(port, host, () => resolve());
    server.on("error", reject);
  });

  const endpoint = {
    node,
    host,
    token,
    server,
    ready,
    port: undefined,
    url: undefined,
  };

  endpoint.close = async () => {
    try { await ready; } catch { /* never bound */ }
    return new Promise((resolve) => {
      if (!server.listening) { resolve(); return; }
      server.close(() => resolve());
    });
  };

  const promise = (async () => {
    await ready;
    const addr = server.address();
    endpoint.port = addr && typeof addr === "object" ? addr.port : port;
    endpoint.url = `http://${host}:${endpoint.port}`;
    return endpoint;
  })();

  // Convenience handles for callers that do not await.
  promise.server = server;
  promise.ready = ready;
  promise.close = endpoint.close;
  promise.host = host;

  return promise;
}
