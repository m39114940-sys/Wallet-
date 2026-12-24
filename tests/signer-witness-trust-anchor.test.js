import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSignerWitnessTrustAnchor } from "../node/signer-witness-trust-anchor.js";

const chainId = "snn-trust-anchor-test";
const valid = {
  version: 1,
  chainId,
  trustedLightBlock: {
    signed_header: {
      header: { chain_id: chainId, height: "42" },
      commit: { height: "42", signatures: [{ block_id_flag: 2, signature: "test" }] },
    },
    validator_set: { validators: [{ address: "validator-a" }] },
    next_validator_set: { validators: [{ address: "validator-a" }] },
    provider: "trusted-bootstrap",
  },
  options: { trust_threshold: [1, 3], trusting_period: 1209600, clock_drift: 5 },
};

function withTrustFile(run, mode = 0o400) {
  const root = mkdtempSync(join(tmpdir(), "snn-trust-anchor-"));
  chmodSync(root, 0o700);
  const path = join(root, "trust.json");
  writeFileSync(path, JSON.stringify(valid), { flag: "wx", mode });
  try { return run({ root, path }); }
  finally { rmSync(root, { recursive: true, force: true }); }
}

test("loads a chain-bound local trust anchor from a private file", () => {
  withTrustFile(({ path }) => {
    const anchor = loadSignerWitnessTrustAnchor(path, chainId);
    assert.equal(anchor.version, 1);
    assert.equal(anchor.chainId, chainId);
    assert.equal(anchor.trustedLightBlock.signed_header.header.height, "42");
    assert.deepEqual(anchor.options.trust_threshold, [1, 3]);
  });
});

test("rejects a trust anchor readable by group or other users", { skip: process.platform === "win32" }, () => {
  withTrustFile(({ path }) => {
    assert.throws(
      () => loadSignerWitnessTrustAnchor(path, chainId),
      { code: "SIGNER_TRUST_ANCHOR_FILE_UNSAFE" },
    );
  }, 0o644);
});

test("rejects an owner-writable trust-anchor file", { skip: process.platform === "win32" }, () => {
  withTrustFile(({ path }) => {
    assert.throws(
      () => loadSignerWitnessTrustAnchor(path, chainId),
      { code: "SIGNER_TRUST_ANCHOR_FILE_UNSAFE" },
    );
  }, 0o600);
});

test("rejects a trust anchor for another chain", () => {
  withTrustFile(({ path }) => {
    assert.throws(
      () => loadSignerWitnessTrustAnchor(path, "different-chain"),
      { code: "SIGNER_TRUST_ANCHOR_IDENTITY_INVALID" },
    );
  });
});

test("rejects symlinked trust-anchor files", { skip: process.platform === "win32" }, () => {
  const root = mkdtempSync(join(tmpdir(), "snn-trust-anchor-link-"));
  chmodSync(root, 0o700);
  const target = join(root, "target.json");
  const link = join(root, "trust.json");
  writeFileSync(target, JSON.stringify(valid), { flag: "wx", mode: 0o400 });
  symlinkSync(target, link);
  try {
    assert.throws(
      () => loadSignerWitnessTrustAnchor(link, chainId),
      { code: "SIGNER_TRUST_ANCHOR_FILE_UNSAFE" },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects trust anchors reached through a symlinked ancestor directory", { skip: process.platform === "win32" }, () => {
  const root = mkdtempSync(join(tmpdir(), "snn-trust-anchor-ancestor-"));
  chmodSync(root, 0o700);
  const real = join(root, "real");
  const alias = join(root, "alias");
  mkdirSync(real, { mode: 0o700 });
  const target = join(real, "trust.json");
  writeFileSync(target, JSON.stringify(valid), { flag: "wx", mode: 0o400 });
  symlinkSync(real, alias, "dir");
  try {
    assert.throws(
      () => loadSignerWitnessTrustAnchor(join(alias, "trust.json"), chainId),
      { code: "SIGNER_TRUST_ANCHOR_DIRECTORY_UNSAFE" },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects trust-anchor files when the parent directory is writable by others", { skip: process.platform === "win32" }, () => {
  const root = mkdtempSync(join(tmpdir(), "snn-trust-anchor-dir-"));
  const path = join(root, "trust.json");
  writeFileSync(path, JSON.stringify(valid), { flag: "wx", mode: 0o400 });
  chmodSync(root, 0o777);
  try {
    assert.throws(
      () => loadSignerWitnessTrustAnchor(path, chainId),
      { code: "SIGNER_TRUST_ANCHOR_DIRECTORY_UNSAFE" },
    );
  } finally {
    chmodSync(root, 0o700);
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects a trust anchor without a complete pinned LightBlock", () => {
  withTrustFile(({ path }) => {
    const value = structuredClone(valid);
    delete value.trustedLightBlock.signed_header.commit;
    chmodSync(path, 0o600);
    writeFileSync(path, JSON.stringify(value), { flag: "w", mode: 0o600 });
    chmodSync(path, 0o400);
    assert.throws(
      () => loadSignerWitnessTrustAnchor(path, chainId),
      { code: "SIGNER_TRUST_ANCHOR_LIGHT_BLOCK_INVALID" },
    );
  });
});

test("rejects malformed or unknown trust policy fields", () => {
  withTrustFile(({ path }) => {
    const value = structuredClone(valid);
    value.options.trust_threshold = [2, 2];
    chmodSync(path, 0o600);
    writeFileSync(path, JSON.stringify(value), { flag: "w", mode: 0o600 });
    chmodSync(path, 0o400);
    assert.throws(
      () => loadSignerWitnessTrustAnchor(path, chainId),
      { code: "SIGNER_TRUST_ANCHOR_OPTIONS_INVALID" },
    );
  });
  withTrustFile(({ path }) => {
    const value = structuredClone(valid);
    value.options.skip_verification = true;
    chmodSync(path, 0o600);
    writeFileSync(path, JSON.stringify(value), { flag: "w", mode: 0o600 });
    chmodSync(path, 0o400);
    assert.throws(
      () => loadSignerWitnessTrustAnchor(path, chainId),
      { code: "SIGNER_TRUST_ANCHOR_OPTIONS_INVALID" },
    );
  });
});
