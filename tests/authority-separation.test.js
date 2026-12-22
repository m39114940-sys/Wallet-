import { test } from "node:test";
import assert from "node:assert/strict";
import { validateAuthoritySeparation } from "../node/authority-separation.js";

const id = (n) => "id-" + n;
const key = (n) => "key-" + n;
const host = (n) => "host-" + n;

test("valid separation passes", () => {
  const cfg = {
    INTENT: { key: key(1), device: "dev1", host: host(1) },
    KEY: { key: key(2), device: "dev2", host: host(2) },
    RESULT: { key: key(3), device: "dev3", host: host(3) },
    ANCHOR: { key: key(4), device: "dev4", host: host(4) },
  };
  assert.deepEqual(validateAuthoritySeparation(cfg), { ok: true, roles: ["INTENT", "KEY", "RESULT", "ANCHOR"] });
});

test("shared key fails", () => {
  const cfg = {
    INTENT: { key: key(1), host: host(1) },
    KEY: { key: key(1), host: host(2) },
    RESULT: { key: key(3), host: host(3) },
    ANCHOR: { key: key(4), host: host(4) },
  };
  assert.throws(() => validateAuthoritySeparation(cfg), (e) => e.code === "AUTHORITY_SEPARATION_SHARED_KEY");
});

test("missing role fails", () => {
  const cfg = {
    INTENT: { key: key(1), host: host(1) },
    KEY: { key: key(2), host: host(2) },
    RESULT: { key: key(3), host: host(3) },
  };
  assert.throws(() => validateAuthoritySeparation(cfg), (e) => e.code === "AUTHORITY_SEPARATION_ROLE_MISSING");
});

test("array form works", () => {
  const arr = [
    { role: "INTENT", key: "a", host: "h1" },
    { role: "KEY", key: "b", host: "h2" },
    { role: "RESULT", key: "c", host: "h3" },
    { role: "ANCHOR", key: "d", host: "h4" },
  ];
  assert.ok(validateAuthoritySeparation(arr).ok);
});

test("shared host fails", () => {
  const cfg = {
    INTENT: { key: "a", host: "h" },
    KEY: { key: "b", host: "h" },
    RESULT: { key: "c", host: "h2" },
    ANCHOR: { key: "d", host: "h3" },
  };
  assert.throws(() => validateAuthoritySeparation(cfg), (e) => e.code === "AUTHORITY_SEPARATION_SHARED_HOST");
});
