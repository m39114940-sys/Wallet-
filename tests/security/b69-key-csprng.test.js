import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const KEY_FILES = [
  "node/key-provider.js",
  "node/keyfile.js",
  "node/wallet-storage.js",
  "node/keystore-provider.js",
  "chain/pqc/hybrid-signature.js",
  "chain/pqc/hybrid-key-vault.js",
  "js/signing.js",
  "js/keystore.js",
];

test("B69 key: no Math.random in key paths", () => {
  for (const f of KEY_FILES) {
    const src = readFileSync(f, "utf8");
    assert.ok(!/Math\.random/.test(src), `${f} uses Math.random`);
  }
});

test("B69 key: no console logging of secret material in key paths", () => {
  for (const f of KEY_FILES) {
    const src = readFileSync(f, "utf8");
    const lines = src.split("\\n");
    for (const line of lines) {
      if (/console\.(log|error|warn|info|debug)/.test(line)) {
        assert.ok(!/(privateKey|seed|secret|password|passphrase|token)/i.test(line), `${f} logs secret material: ${line.trim()}`);
      }
    }
  }
});
