// B129: redacted node diagnostics bundle with a tamper-evident digest.
//
// A diagnostics bundle is the support artifact an operator hands to a reviewer
// or an incident responder. It must be safe to share: every string passes
// through the redactor before it is hashed or written, and verification fails
// closed if any secret-shaped value is still present or the digest differs.
import { chmodSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { canonicalJson, sha256Hex } from "../chain/crypto.js";

export const DIAGNOSTICS_SCHEMA = "snn-diagnostics-bundle-v1";
export const DIAGNOSTICS_VERSION = 1;
export const REDACTED = "[REDACTED]";
export const MAX_LOG_LINES = 500;

export class DiagnosticsError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "DiagnosticsError";
    this.code = code;
  }
}

const SENSITIVE_KEY = /^(?:password|passphrase|secret|token|auth|authorization|api[_-]?key|private[_-]?key|signing[_-]?key|mnemonic|seed|seedphrase|sessionkey|session[_-]?key|bearer|credentials?)$/i;

const PEM_PRIVATE = new RegExp(
  "-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\\s\\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----",
  "g",
);

const KEY_ASSIGNMENT = /\b(password|passphrase|secret|token|authorization|api[_-]?key|private[_-]?key|mnemonic|seed|session[_-]?key)\b(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;\\"']+)/gi;

const BEARER_TOKEN = /\bBearer\s+([A-Za-z0-9._~+/=-]{8,})/gi;

const LONG_HEX = /\b(?:0x)?[0-9a-fA-F]{128,}\b/g;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function redactText(input) {
  if (typeof input !== "string" || input.length === 0) return input;
  let out = input.replace(PEM_PRIVATE, REDACTED);
  out = out.replace(BEARER_TOKEN, `Bearer ${REDACTED}`);
  out = out.replace(KEY_ASSIGNMENT, (_match, key, sep) => `${key}${sep}${REDACTED}`);
  out = out.replace(LONG_HEX, REDACTED);
  return out;
}

export function containsSecretMaterial(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? null);
  if (typeof text !== "string") return false;
  if (new RegExp(PEM_PRIVATE.source).test(text)) return true;
  if (/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i.test(text)) return true;
  if (/\b(?:0x)?[0-9a-fA-F]{128,}\b/.test(text)) return true;
  for (const match of text.matchAll(new RegExp(KEY_ASSIGNMENT.source, "gi"))) {
    const assigned = String(match[3] ?? "").replace(/^["']|["']$/g, "");
    if (assigned.length > 0 && assigned !== REDACTED) return true;
  }
  return false;
}

export function redactValue(value) {
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.map((item) => redactValue(item));
  if (isPlainObject(value)) {
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      if (SENSITIVE_KEY.test(key)) {
        out[key] = REDACTED;
        continue;
      }
      out[key] = redactValue(entry);
    }
    return out;
  }
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number" && !Number.isFinite(value)) return null;
  if (value === undefined) return null;
  return value;
}

function bundleDigest(body) {
  return sha256Hex(canonicalJson(body));
}

export function buildDiagnosticsBundle(sections = {}, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const clean = redactValue(sections);
  const body = isPlainObject(clean) ? clean : {};
  if (typeof body.schema === "string" && body.schema !== DIAGNOSTICS_SCHEMA) {
    throw new DiagnosticsError("DIAGNOSTICS_SCHEMA_INVALID", `unexpected schema: ${body.schema}`);
  }
  if (Object.prototype.hasOwnProperty.call(body, "digest")) {
    throw new DiagnosticsError("DIAGNOSTICS_DIGEST_CONFLICT", "sections must not carry a digest");
  }
  const bundle = {
    schema: DIAGNOSTICS_SCHEMA,
    bundleVersion: DIAGNOSTICS_VERSION,
    generatedAt: now,
    ...body,
  };
  const digest = bundleDigest(bundle);
  bundle.digest = digest;
  if (containsSecretMaterial(bundle)) {
    throw new DiagnosticsError("DIAGNOSTICS_SECRET_REMAINS", "redacted bundle still matches a secret pattern");
  }
  return bundle;
}

export function verifyDiagnosticsBundle(bundle) {
  const errors = [];
  if (!isPlainObject(bundle)) {
    return { ok: false, errors: ["bundle is not an object"] };
  }
  if (bundle.schema !== DIAGNOSTICS_SCHEMA) {
    errors.push(`schema mismatch: ${String(bundle.schema)}`);
  }
  if (bundle.bundleVersion !== DIAGNOSTICS_VERSION) {
    errors.push(`bundleVersion mismatch: ${String(bundle.bundleVersion)}`);
  }
  if (typeof bundle.digest !== "string" || !/^[0-9a-f]{64}$/.test(bundle.digest)) {
    errors.push("missing or malformed digest");
  } else {
    const { digest, ...rest } = bundle;
    const expected = bundleDigest(rest);
    if (expected !== digest) errors.push(`digest mismatch: expected ${digest}, computed ${expected}`);
  }
  if (containsSecretMaterial(bundle)) {
    errors.push("secret-shaped value found in bundle");
  }
  return { ok: errors.length === 0, errors };
}

export function writeDiagnosticsBundle(path, bundle) {
  const check = verifyDiagnosticsBundle(bundle);
  if (!check.ok) {
    throw new DiagnosticsError("DIAGNOSTICS_INVALID", check.errors.join("; "));
  }
  const target = resolve(path);
  const tmp = join(dirname(target), `.${process.pid}.${Date.now()}.diagnostics.tmp`);
  writeFileSync(tmp, `${JSON.stringify(bundle, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, target);
  try { chmodSync(target, 0o600); } catch { /* keep the mode the platform allows */ }
  return target;
}

export function readDiagnosticsBundle(path) {
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    throw new DiagnosticsError("DIAGNOSTICS_UNREADABLE", `cannot read bundle: ${err?.code ?? err?.message ?? String(err)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new DiagnosticsError("DIAGNOSTICS_PARSE_FAILED", "bundle is not valid JSON");
  }
  const check = verifyDiagnosticsBundle(parsed);
  if (!check.ok) {
    throw new DiagnosticsError("DIAGNOSTICS_INVALID", check.errors.join("; "));
  }
  return parsed;
}

export function renderDiagnosticsMarkdown(bundle) {
  const lines = [
    "# Node diagnostics bundle",
    "",
    `- schema: ${bundle.schema}`,
    `- generated: ${new Date(bundle.generatedAt).toISOString()}`,
    `- digest: ${bundle.digest}`,
  ];
  if (bundle.package && typeof bundle.package === "object") {
    lines.push(`- package: ${String(bundle.package.name ?? "unknown")} ${String(bundle.package.version ?? "unknown")}`);
  }
  if (bundle.runtime && typeof bundle.runtime === "object") {
    lines.push(`- runtime: node ${String(bundle.runtime.node ?? "unknown")} on ${String(bundle.runtime.platform ?? "unknown")}/${String(bundle.runtime.arch ?? "unknown")}`);
  }
  if (bundle.releaseGate && typeof bundle.releaseGate === "object") {
    lines.push(`- release gate: ${bundle.releaseGate.ok ? "PASS" : "FAIL"} (${Array.isArray(bundle.releaseGate.checks) ? bundle.releaseGate.checks.length : 0} checks)`);
    for (const check of bundle.releaseGate.checks ?? []) {
      lines.push(`  - ${check.ok ? "PASS" : "FAIL"} ${String(check.name)}: ${redactText(String(check.detail ?? ""))}`);
    }
  }
  lines.push("");
  lines.push("Secrets are redacted before hashing. Verify the file with `node scripts/diagnostics.mjs --verify <file>`.");
  return `${lines.join("\n")}\n`;
}

export function collectDiagnostics(options = {}) {
  const root = resolve(options.root ?? process.cwd());
  let pkg = { name: null, version: null };
  try {
    const parsed = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    pkg = { name: parsed.name ?? null, version: parsed.version ?? null };
  } catch {
    pkg = { name: null, version: null };
  }
  const mem = typeof process.memoryUsage === "function" ? process.memoryUsage() : {};
  const runtime = {
    node: process.versions.node,
    platform: process.platform,
    arch: process.arch,
    pid: process.pid,
    uptimeSec: Math.round(process.uptime()),
    memoryRss: mem.rss ?? null,
    memoryHeapUsed: mem.heapUsed ?? null,
    ...(isPlainObject(options.runtime) ? options.runtime : {}),
  };

  let logs = null;
  if (typeof options.logText === "string") {
    const parts = options.logText.split(/\r?\n/);
    logs = parts.slice(-MAX_LOG_LINES).join("\n");
  } else if (Array.isArray(options.logs)) {
    logs = options.logs.slice(-MAX_LOG_LINES).join("\n");
  }

  const sections = {
    package: pkg,
    runtime,
    chain: isPlainObject(options.chain) ? options.chain : null,
    health: isPlainObject(options.health) ? options.health : null,
    metrics: isPlainObject(options.metrics) ? options.metrics : null,
    storage: Array.isArray(options.storage) ? options.storage : null,
    peers: Array.isArray(options.peers) ? options.peers : null,
    releaseGate: isPlainObject(options.releaseGate) ? options.releaseGate : null,
    logs,
  };
  const pruned = {};
  for (const [key, value] of Object.entries(sections)) {
    if (value !== null) pruned[key] = value;
  }
  return buildDiagnosticsBundle(pruned, { now: options.now });
}

export default {
  DIAGNOSTICS_SCHEMA,
  DIAGNOSTICS_VERSION,
  collectDiagnostics,
  buildDiagnosticsBundle,
  verifyDiagnosticsBundle,
  readDiagnosticsBundle,
  writeDiagnosticsBundle,
  renderDiagnosticsMarkdown,
  redactText,
  redactValue,
  containsSecretMaterial,
};
