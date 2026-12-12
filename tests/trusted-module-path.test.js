import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertTrustedModulePath } from "../node/trusted-module-path.js";

const supported = typeof process.getuid === "function";

test("trusted module path accepts a signer-owned private module", { skip: !supported }, () => {
  const root = mkdtempSync(join(tmpdir(), "snn-trusted-module-"));
  try {
    chmodSync(root, 0o700);
    const file = join(root, "provider.mjs");
    writeFileSync(file, "export const ok = true;\n", { mode: 0o600 });
    assert.equal(assertTrustedModulePath(file), file);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("trusted module path rejects a group/world-writable parent", { skip: !supported }, () => {
  const root = mkdtempSync(join(tmpdir(), "snn-trusted-module-"));
  try {
    chmodSync(root, 0o777);
    const file = join(root, "provider.mjs");
    writeFileSync(file, "export const ok = true;\n", { mode: 0o600 });
    assert.throws(() => assertTrustedModulePath(file), /must not be group\/world writable/);
  } finally {
    chmodSync(root, 0o700);
    rmSync(root, { recursive: true, force: true });
  }
});

test("trusted module path rejects symlink components", { skip: !supported }, () => {
  const root = mkdtempSync(join(tmpdir(), "snn-trusted-module-"));
  try {
    chmodSync(root, 0o700);
    const target = join(root, "real.mjs");
    const link = join(root, "provider.mjs");
    writeFileSync(target, "export const ok = true;\n", { mode: 0o600 });
    symlinkSync(target, link);
    assert.throws(() => assertTrustedModulePath(link), /must not contain symbolic links/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("trusted module path rejects a writable module file", { skip: !supported }, () => {
  const root = mkdtempSync(join(tmpdir(), "snn-trusted-module-"));
  try {
    chmodSync(root, 0o700);
    const file = join(root, "provider.mjs");
    writeFileSync(file, "export const ok = true;\n", { mode: 0o666 });
    chmodSync(file, 0o666);
    assert.throws(() => assertTrustedModulePath(file), /must not be group\/world writable/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("trusted module path rejects a symlinked parent directory", { skip: !supported }, () => {
  const root = mkdtempSync(join(tmpdir(), "snn-trusted-module-"));
  try {
    chmodSync(root, 0o700);
    const realDir = join(root, "real");
    const linkedDir = join(root, "linked");
    const file = join(realDir, "provider.mjs");
    mkdirSync(realDir, { mode: 0o700 });
    writeFileSync(file, "export const ok = true;\\n", { mode: 0o600 });
    symlinkSync(realDir, linkedDir, "dir");
    assert.throws(() => assertTrustedModulePath(join(linkedDir, "provider.mjs")), /must not contain symbolic links/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
