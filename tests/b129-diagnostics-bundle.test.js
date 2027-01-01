import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DiagnosticsError,
  buildDiagnosticsBundle,
  collectDiagnostics,
  containsSecretMaterial,
  readDiagnosticsBundle,
  redactText,
  verifyDiagnosticsBundle,
  writeDiagnosticsBundle,
} from "../node/diagnostics-bundle.js";

const PEM_BODY = ["-----BEGIN " + "PRIVATE KEY-----", "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC", "-----END " + "PRIVATE KEY-----"].join("\n");

test("b129: bundle redacts secrets, hashes canonically and verifies", () => {
  const bundle = collectDiagnostics({
    logs: [
      `password: hunter2`,
      `Bearer abcdefgh12345678`,
      `token=supersecrettoken`,
      PEM_BODY,
      "ab".repeat(80),
      "normal log line block height 42",
    ],
    metrics: { height: 42, authorization: "Bearer zzzzzzzzzzzzzzzz" },
    health: { status: "ok", secret: { nested: "value" } },
    now: 1798800000000,
  });

  assert.equal(bundle.schema, "snn-diagnostics-bundle-v1");
  assert.match(bundle.digest, /^[0-9a-f]{64}$/);
  assert.match(bundle.logs, /normal log line block height 42/);
  for (const leaked of ["hunter2", "abcdefgh12345678", "supersecrettoken", "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC", "ab".repeat(80), "zzzzzzzzzzzzzzzz"]) {
    assert.ok(!JSON.stringify(bundle).includes(leaked), `secret leaked: ${leaked.slice(0, 12)}`);
  }
  assert.equal(bundle.metrics.authorization, "[REDACTED]");
  assert.equal(bundle.health.secret, "[REDACTED]");
  assert.equal(containsSecretMaterial(bundle), false);
  assert.deepEqual(verifyDiagnosticsBundle(bundle), { ok: true, errors: [] });
});

test("b129: tampering and residual secrets fail verification closed", () => {
  const bundle = buildDiagnosticsBundle({ chain: { height: 7 }, now: 1 });
  const tampered = { ...bundle, chain: { height: 8 } };
  const result = verifyDiagnosticsBundle(tampered);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.startsWith("digest mismatch")));

  const injected = {
    ...bundle,
    logs: "bearer abcdefgh12345678",
  };
  const injectedResult = verifyDiagnosticsBundle(injected);
  assert.equal(injectedResult.ok, false);
  assert.ok(injectedResult.errors.some((e) => /secret-shaped/.test(e)));

  assert.equal(verifyDiagnosticsBundle({ schema: "wrong" }).ok, false);
  assert.equal(verifyDiagnosticsBundle(null).ok, false);
  assert.equal(redactText("api_key=abc123").includes("abc123"), false);
  assert.throws(
    () => buildDiagnosticsBundle({ schema: "snn-other-v1" }),
    (err) => err instanceof DiagnosticsError && err.code === "DIAGNOSTICS_SCHEMA_INVALID",
  );
});

test("b129: write and read round trip, tampered file refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-diag-"));
  const bundle = collectDiagnostics({ logs: ["password: topsecret"], now: 1798800000001 });
  const path = writeDiagnosticsBundle(join(dir, "bundle.json"), bundle);
  if (process.platform !== "win32") {
    assert.equal(statSync(path).mode & 0o777, 0o600);
  }
  const read = readDiagnosticsBundle(path);
  assert.equal(read.digest, bundle.digest);
  assert.equal(read.logs, "password: [REDACTED]");

  writeFileSync(path, readFileSync(path, "utf8").replace("password: [REDACTED]", "password: hijacked"));
  assert.throws(
    () => readDiagnosticsBundle(path),
    (err) => err instanceof DiagnosticsError && err.code === "DIAGNOSTICS_INVALID",
  );
  assert.throws(
    () => readDiagnosticsBundle(join(dir, "missing.json")),
    (err) => err instanceof DiagnosticsError && err.code === "DIAGNOSTICS_UNREADABLE",
  );
  assert.throws(
    () => writeDiagnosticsBundle(join(dir, "bad.json"), { schema: "snn-diagnostics-bundle-v1" }),
    (err) => err instanceof DiagnosticsError && err.code === "DIAGNOSTICS_INVALID",
  );
});

test("b129: CLI builds a verifiable redacted bundle and rejects bad input", () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-diag-cli-"));
  const logPath = join(dir, "node.log");
  writeFileSync(logPath, "startup ok\npassword: cli-secret-value\nBearer cliBearerToken123456\n");
  const outDir = join(dir, "out");

  const build = spawnSync(process.execPath, ["scripts/diagnostics.mjs", "--out", outDir, "--log", logPath, "--json"], {
    cwd: process.cwd(),
    encoding: "utf8",
  });
  assert.equal(build.status, 0, build.stderr);
  const report = JSON.parse(build.stdout.trim());
  assert.equal(report.ok, true);
  assert.match(report.digest, /^[0-9a-f]{64}$/);
  const raw = readFileSync(report.json, "utf8");
  assert.ok(!raw.includes("cli-secret-value"));
  assert.ok(!raw.includes("cliBearerToken123456"));
  assert.ok(raw.includes("startup ok"));

  const verify = spawnSync(process.execPath, ["scripts/diagnostics.mjs", "--verify", report.json], {
    cwd: process.cwd(),
    encoding: "utf8",
  });
  assert.equal(verify.status, 0, verify.stderr);
  assert.match(verify.stdout, /diagnostics: OK/);

  writeFileSync(report.json, raw.replace("startup ok", "startup altered"));
  const badVerify = spawnSync(process.execPath, ["scripts/diagnostics.mjs", "--verify", report.json], {
    cwd: process.cwd(),
    encoding: "utf8",
  });
  assert.equal(badVerify.status, 1);

  const badArgs = spawnSync(process.execPath, ["scripts/diagnostics.mjs", "--nope"], {
    cwd: process.cwd(),
    encoding: "utf8",
  });
  assert.equal(badArgs.status, 2);
});
