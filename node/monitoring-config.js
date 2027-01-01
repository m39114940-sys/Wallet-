// Monitoring configuration (B125, 1.0.0-rc1).
//
// node/metrics.js and node/metrics-endpoint.js already existed, but no command
// started the endpoint, so an operator had no way to scrape a node. This module
// turns two command line values into validated endpoint options, and the node CLI
// starts the endpoint with them.
//
// Rules:
//   - a metrics port and a token file go together,
//   - the port must be a real port and must differ from the p2p and wallet ports,
//   - the host must be loopback (the endpoint also enforces this),
//   - the token is read from a file, bounded, and never printed.
import { readFileSync, statSync } from "node:fs";
import { isLoopbackHost } from "./metrics-endpoint.js";

export const MAX_METRICS_TOKEN_BYTES = 512;
export const MIN_METRICS_TOKEN_LENGTH = 16;

export class MonitoringConfigError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "MonitoringConfigError";
    this.code = code;
  }
}

function readTokenFile(path) {
  let stats;
  try {
    stats = statSync(path);
  } catch {
    throw new MonitoringConfigError("METRICS_TOKEN_UNREADABLE", "metrics token file is missing");
  }
  if (!stats.isFile()) throw new MonitoringConfigError("METRICS_TOKEN_UNREADABLE", "metrics token path must be a regular file");
  if (stats.size === 0 || stats.size > MAX_METRICS_TOKEN_BYTES) {
    throw new MonitoringConfigError("METRICS_TOKEN_INVALID", `metrics token file must be between 1 and ${MAX_METRICS_TOKEN_BYTES} bytes`);
  }
  const token = readFileSync(path, "utf8").trim();
  if (token.length < MIN_METRICS_TOKEN_LENGTH) {
    throw new MonitoringConfigError("METRICS_TOKEN_INVALID", `metrics token must be at least ${MIN_METRICS_TOKEN_LENGTH} characters`);
  }
  if (!/^[\x21-\x7e]+$/.test(token)) {
    throw new MonitoringConfigError("METRICS_TOKEN_INVALID", "metrics token must be printable ASCII without spaces");
  }
  return token;
}

// Returns null when monitoring is off, otherwise options for createMetricsEndpoint().
export function resolveMetricsConfig(options = {}, deps = {}) {
  const port = options.port;
  const tokenFile = options.tokenFile;
  const host = options.host ?? "127.0.0.1";
  const readToken = typeof deps.readToken === "function" ? deps.readToken : readTokenFile;

  if (port === undefined && tokenFile === undefined) return null;
  if (port === undefined || tokenFile === undefined) {
    throw new MonitoringConfigError("METRICS_CONFIG_INCOMPLETE", "--metrics-port and --metrics-token-file must be used together");
  }
  const numericPort = Number(port);
  if (!Number.isInteger(numericPort) || numericPort < 1 || numericPort > 65535) {
    throw new MonitoringConfigError("METRICS_PORT_INVALID", "--metrics-port must be an integer between 1 and 65535");
  }
  if (numericPort === Number(options.p2pPort) || numericPort === Number(options.walletApiPort)) {
    throw new MonitoringConfigError("METRICS_PORT_INVALID", "--metrics-port must differ from --port and --wallet-api-port");
  }
  if (!isLoopbackHost(host)) {
    throw new MonitoringConfigError("METRICS_HOST_INVALID", "--metrics-host must be loopback; use a local scraper");
  }
  return { port: numericPort, host, token: readToken(tokenFile) };
}

export default { MonitoringConfigError, resolveMetricsConfig };
