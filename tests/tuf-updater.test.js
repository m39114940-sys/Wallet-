import test from "node:test";
import assert from "node:assert/strict";
import * as T from "../node/tuf-updater.js";

const now = 1000;
const root = {
  version: 1, expiresAt: 2000, threshold: 2,
  keys: { k1: {}, k2: {} },
  roles: {},
  signatures: [{ keyId: "k1", signature: "sig1" }, { keyId: "k2", signature: "sig2" }],
};

test("validateRootMetadata accepts valid", () => {
  assert.equal(T.validateRootMetadata(root, { now }), true);
});

test("validateRootMetadata rejects expired", () => {
  assert.throws(() => T.validateRootMetadata({ ...root, expiresAt: 500 }, { now }), (e) => e.code === "TUF_ROOT_EXPIRED");
});

test("validateRootMetadata rejects insufficient signatures", () => {
  assert.throws(() => T.validateRootMetadata({ ...root, signatures: [{ keyId: "k1", signature: "s" }] }, { now }), (e) => e.code === "TUF_ROOT_INSUFFICIENT_SIGNATURES");
});

test("checkVersionMonotonicity rejects rollback", () => {
  assert.throws(() => T.checkVersionMonotonicity(5, 3), (e) => e.code === "TUF_ROLLBACK_DETECTED");
  assert.equal(T.checkVersionMonotonicity(3, 5), true);
});

test("checkExpiry rejects expired", () => {
  assert.throws(() => T.checkExpiry({ expiresAt: 500 }, now), (e) => e.code === "TUF_EXPIRED");
});

test("checkFreeze detects freeze", () => {
  assert.throws(() => T.checkFreeze({ version: 1, fetchedAt: 0 }, 1, now, 10), (e) => e.code === "TUF_FREEZE_DETECTED");
});

test("checkMixAndMatch rejects mismatch", () => {
  assert.throws(() => T.checkMixAndMatch({ snapshot: { targetsVersion: 2, version: 1 }, targets: { version: 3 } }), (e) => e.code === "TUF_MIX_AND_MATCH");
});

test("verifyTarget rejects hash mismatch", () => {
  assert.throws(() => T.verifyTarget({ hash: "a".repeat(64), length: 10 }, { expectedHash: "b".repeat(64) }), (e) => e.code === "TUF_TARGET_HASH_MISMATCH");
});

test("checkDelegatedRole covers path", () => {
  const role = { name: "targets", paths: ["images/*"], threshold: 1, keyIds: ["k1"] };
  assert.equal(T.checkDelegatedRole(role, "images/foo", { threshold: 1 }), true);
  assert.throws(() => T.checkDelegatedRole(role, "other/foo", { threshold: 1 }), (e) => e.code === "TUF_ROLE_PATH_NOT_COVERED");
});

test("nodeStatus fail-closed", () => {
  const s = T.nodeStatus({ verified: false, error: "bad" });
  assert.equal(s.failClosed, true);
  assert.equal(s.verified, false);
});
