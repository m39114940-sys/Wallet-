import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const REQUIRED = [
  "Strict-Transport-Security",
  "Content-Security-Policy",
  "X-Content-Type-Options",
  "X-Frame-Options",
  "Referrer-Policy",
  "Permissions-Policy",
  "Cross-Origin-Opener-Policy",
];

test("_headers sets every required security header", () => {
  const text = readFileSync(join(root, "_headers"), "utf8");
  for (const name of REQUIRED) assert.match(text, new RegExp(`^\\s+${name}:`, "m"), name);
});

test("the server policy forbids framing and inline or external scripts", () => {
  const text = readFileSync(join(root, "_headers"), "utf8");
  assert.match(text, /frame-ancestors 'none'/);
  assert.match(text, /script-src 'self';/);
  assert.doesNotMatch(text, /script-src[^;]*unsafe-/);
});

test("the Caddy example sets the same headers and hides the server name", () => {
  const text = readFileSync(join(root, "deploy", "Caddyfile.example"), "utf8");
  for (const name of REQUIRED) assert.match(text, new RegExp(name), name);
  assert.match(text, /-Server/);
});

test("the CSP in _headers matches the one in index.html, apart from frame-ancestors", () => {
  const headers = readFileSync(join(root, "_headers"), "utf8");
  const html = readFileSync(join(root, "index.html"), "utf8");
  const meta = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)[1];
  const server = headers.match(/Content-Security-Policy: (.+)/)[1];
  assert.equal(server.replace("; frame-ancestors 'none'", ""), meta);
});
