// Runnable external signer witness server.
// It binds the durable witness record store to the mTLS HTTPS transport and the
// provider-neutral witness service, so one deployment can serve read, enrollment,
// generation/digest compare-and-set, and digest-only updates for one validator identity.
// Fail-closed rules: an incomplete or unknown configuration field, unreadable TLS
// material, a locked or unverifiable state directory, and an unapproved enrollment
// all refuse service. Nothing is provisioned automatically, and no secret is logged.
import { createHash, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { createSignerWitnessService } from "./signer-witness-service.js";
import { createSignerWitnessHttpsServer } from "./signer-witness-https.js";
import { createWitnessFileBackend } from "./witness-file-backend.js";
import { parseJsonWithoutDuplicateKeys } from "./strict-json.js";

const HASH = /^[0-9a-f]{64}$/;
const MAX_CONFIG_BYTES = 256 * 1024;
const MAX_TLS_BYTES = 64 * 1024;
const CONFIG_FIELDS = "clients|enrollmentApprovalDigests|listen|maxRequestBytes|stateDirectory|timeoutMs|tls|version";
const LISTEN_FIELDS = "host|port";
const TLS_FIELDS = "certFile|clientCaFile|keyFile";
const DEFAULT_TIMEOUT_MS = 3000;
const DEFAULT_MAX_REQUEST_BYTES = 4096;

function fail(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function absolutePath(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 4096 && isAbsolute(value);
}

export function validateWitnessServerConfig(config) {
  if (!config || typeof config !== "object" || Array.isArray(config) ||
      Object.keys(config).sort().join("|") !== CONFIG_FIELDS || config.version !== 1) {
    throw fail("WITNESS_CONFIG_INVALID");
  }
  const { listen, tls, stateDirectory, clients, enrollmentApprovalDigests } = config;
  if (!listen || typeof listen !== "object" || Array.isArray(listen) ||
      Object.keys(listen).sort().join("|") !== LISTEN_FIELDS ||
      typeof listen.host !== "string" || listen.host.length < 1 || listen.host.length > 255 ||
      !Number.isSafeInteger(listen.port) || listen.port < 0 || listen.port > 65535) {
    throw fail("WITNESS_CONFIG_INVALID");
  }
  if (!tls || typeof tls !== "object" || Array.isArray(tls) ||
      Object.keys(tls).sort().join("|") !== TLS_FIELDS ||
      !absolutePath(tls.keyFile) || !absolutePath(tls.certFile) || !absolutePath(tls.clientCaFile)) {
    throw fail("WITNESS_CONFIG_INVALID");
  }
  if (!absolutePath(stateDirectory)) throw fail("WITNESS_CONFIG_INVALID");
  if (!clients || typeof clients !== "object" || Array.isArray(clients) ||
      Object.keys(clients).length === 0 ||
      Object.entries(clients).some(([fingerprint, keys]) =>
        !HASH.test(fingerprint) || !Array.isArray(keys) || keys.length === 0 ||
        keys.some((key) => typeof key !== "string" || !HASH.test(key)))) {
    throw fail("WITNESS_CONFIG_INVALID");
  }
  if (!Array.isArray(enrollmentApprovalDigests) ||
      enrollmentApprovalDigests.some((digest) => typeof digest !== "string" || !HASH.test(digest))) {
    throw fail("WITNESS_CONFIG_INVALID");
  }
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRequestBytes = config.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) {
    throw fail("WITNESS_CONFIG_INVALID");
  }
  if (!Number.isSafeInteger(maxRequestBytes) || maxRequestBytes < 1 || maxRequestBytes > 16384) {
    throw fail("WITNESS_CONFIG_INVALID");
  }
  return Object.freeze({
    version: 1,
    listen: Object.freeze({ host: listen.host, port: listen.port }),
    tls: Object.freeze({ keyFile: tls.keyFile, certFile: tls.certFile, clientCaFile: tls.clientCaFile }),
    stateDirectory,
    clients: Object.freeze(Object.fromEntries(
      Object.entries(clients).map(([fingerprint, keys]) => [fingerprint, Object.freeze([...keys])]),
    )),
    enrollmentApprovalDigests: Object.freeze([...enrollmentApprovalDigests]),
    timeoutMs,
    maxRequestBytes,
  });
}

export async function loadWitnessServerConfig({ configPath }) {
  if (!absolutePath(configPath)) throw fail("WITNESS_CONFIG_INVALID");
  let bytes;
  try {
    bytes = await readFile(configPath);
  } catch {
    throw fail("WITNESS_CONFIG_UNREADABLE");
  }
  if (bytes.length === 0 || bytes.length > MAX_CONFIG_BYTES) throw fail("WITNESS_CONFIG_INVALID");
  let config;
  try {
    config = parseJsonWithoutDuplicateKeys(bytes.toString("utf8"));
  } catch {
    throw fail("WITNESS_CONFIG_INVALID");
  }
  return validateWitnessServerConfig(config);
}

async function readTlsMaterial(path) {
  let bytes;
  try {
    bytes = await readFile(path);
  } catch {
    throw fail("WITNESS_TLS_MATERIAL_UNAVAILABLE");
  }
  if (bytes.length === 0 || bytes.length > MAX_TLS_BYTES) throw fail("WITNESS_TLS_MATERIAL_UNAVAILABLE");
  return bytes.toString("utf8");
}

// Enrollment approvals are deployment-scoped operator tokens held only as SHA-256
// digests, so the configuration file never carries a usable approval value.
function approvalAuthorizer(digests) {
  const allowed = digests.map((hex) => Buffer.from(hex, "hex"));
  return async ({ approval }) => {
    if (typeof approval !== "string" || approval.length === 0) return false;
    const digest = createHash("sha256").update(approval).digest();
    return allowed.some((candidate) => timingSafeEqual(digest, candidate));
  };
}

export async function createWitnessServer(config) {
  const settings = validateWitnessServerConfig(config);
  const [key, cert, clientCa] = await Promise.all([
    readTlsMaterial(settings.tls.keyFile),
    readTlsMaterial(settings.tls.certFile),
    readTlsMaterial(settings.tls.clientCaFile),
  ]);
  const backend = createWitnessFileBackend({ directory: settings.stateDirectory });
  let service;
  try {
    service = createSignerWitnessService({
      backend,
      clients: settings.clients,
      authorizeEnrollment: approvalAuthorizer(settings.enrollmentApprovalDigests),
    });
  } catch (error) {
    backend.close();
    throw error;
  }
  let server;
  try {
    server = createSignerWitnessHttpsServer({
      service,
      key,
      cert,
      clientCa,
      timeoutMs: settings.timeoutMs,
      maxRequestBytes: settings.maxRequestBytes,
    });
  } catch (error) {
    // Do not strand the exclusive state-directory lock when TLS/server setup fails.
    backend.close();
    throw error;
  }
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    await new Promise((resolve) => server.close(() => resolve()));
    backend.close();
  }
  return Object.freeze({ server, backend, close, listen: settings.listen });
}

export async function startWitnessServer({ config, configPath }) {
  const settings = config ? validateWitnessServerConfig(config) : await loadWitnessServerConfig({ configPath });
  const instance = await createWitnessServer(settings);
  try {
    await new Promise((resolve, reject) => {
      const onError = (error) => { instance.server.off("listening", onListening); reject(error); };
      const onListening = () => { instance.server.off("error", onError); resolve(); };
      instance.server.once("error", onError);
      instance.server.once("listening", onListening);
      instance.server.listen(settings.listen.port, settings.listen.host);
    });
  } catch (error) {
    await instance.close();
    throw fail(error?.code ?? "WITNESS_LISTEN_FAILED");
  }
  const address = instance.server.address();
  return Object.freeze({
    server: instance.server,
    host: settings.listen.host,
    port: typeof address === "object" && address ? address.port : settings.listen.port,
    close: instance.close,
  });
}

const ENTRY = process.argv[1] ? pathToFileURL(process.argv[1]).href === import.meta.url : false;

if (ENTRY) {
  const args = process.argv.slice(2);
  const flag = args.indexOf("--config");
  const configPath = flag >= 0 ? args[flag + 1] : args[0];
  let running = null;
  let stopping = false;
  const stop = async (code) => {
    if (stopping) return;
    stopping = true;
    if (running) await running.close().catch(() => {});
    process.exit(code);
  };
  process.on("SIGTERM", () => { stop(0); });
  process.on("SIGINT", () => { stop(0); });
  startWitnessServer({ configPath }).then((started) => {
    running = started;
    process.stdout.write("witness-server ready on " + started.host + ":" + started.port + "\n");
  }).catch((error) => {
    process.stderr.write("witness-server failed: " + (error?.code ?? error?.message ?? "UNKNOWN") + "\n");
    process.exit(1);
  });
}
