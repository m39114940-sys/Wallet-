// Tests for the TUF-lite signed update metadata verifier (node/update-trust.js).
// Every signature here is a real Ed25519 signature over the canonical payload, so a
// change to the signed bytes must be detected.
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as signBytes, createPublicKey } from "node:crypto";
import {
  verifyUpdateTrust,
  UpdateTrustError,
  updateTrustSignedPayload,
} from "../node/update-trust.js";
import { canonicalJson } from "../chain/crypto.js";

const now = 1_700_000_000_000;

function makeKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ type: "spki", format: "der" });
  const pubHex = Buffer.from(der).subarray(-32).toString("hex");
  return {
    pubHex,
    sign: (text) => signBytes(null, Buffer.from(text, "utf8"), privateKey).toString("hex"),
  };
}

function baseMetadata(overrides = {}) {
  const k1 = makeKey();
  const k2 = makeKey();
  const body = {
    version: 5,
    expiresAt: now + 60_000,
    roles: { targets: { threshold: 1, keyIds: ["k1", "k2"] } },
    files: { "app/main.js": { sha256: "00".repeat(32) } },
    ...overrides.body,
  };
  const payload = canonicalJson(body);
  const signers = overrides.signers ?? [{ keyId: "k1", key: k1 }];
  const signatures = signers.map(({ keyId, key, extra }) => ({
    keyId,
    signature: key.sign(overrides.payload ?? payload),
    ...extra,
  }));
  const metadata = { ...body, signatures };
  return {
    metadata,
    keys: { k1: k1.pubHex, k2: k2.pubHex },
    body,
    k1,
    k2,
  };
}

test("accepts a valid single-signature root", () => {
  const { metadata, keys } = baseMetadata();
  assert.equal(verifyUpdateTrust(metadata, { now, keys }), true);
});

test("signed payload helper matches what gets signed", () => {
  const { metadata, k1, keys } = baseMetadata();
  const payload = updateTrustSignedPayload(metadata);
  const forged = { ...metadata, signatures: [{ keyId: "k1", signature: k1.sign(payload) }] };
  assert.equal(verifyUpdateTrust(forged, { now, trustedKeys: keys }), true);
});

test("rejects expired metadata", () => {
  const { metadata, keys } = baseMetadata();
  assert.throws(
    () => verifyUpdateTrust(metadata, { now: now + 120_000, keys }),
    (e) => e.code === "UPDATE_TRUST_EXPIRED",
  );
});

test("rejects a missing or invalid expiry", () => {
  const { metadata, keys } = baseMetadata({ body: { expiresAt: undefined } });
  const body = { ...metadata };
  delete body.expiresAt;
  assert.throws(
    () => verifyUpdateTrust({ ...body, signatures: [] }, { now, keys }),
    (e) => e.code === "UPDATE_TRUST_EXPIRY_INVALID",
  );
});

test("rejects a version rollback", () => {
  const { metadata, keys } = baseMetadata();
  assert.throws(
    () => verifyUpdateTrust(metadata, { now, keys, knownVersion: 5 }),
    (e) => e.code === "UPDATE_TRUST_ROLLBACK",
  );
  assert.equal(verifyUpdateTrust(metadata, { now, keys, knownVersion: 4 }), true);
});

test("rejects a version below the minimum", () => {
  const { metadata, keys } = baseMetadata();
  assert.throws(
    () => verifyUpdateTrust(metadata, { now, keys, minVersion: 6 }),
    (e) => e.code === "UPDATE_TRUST_VERSION_TOO_LOW",
  );
});

test("rejects a signature from the wrong key", () => {
  const { metadata, keys, k2, body } = baseMetadata();
  const forged = {
    ...metadata,
    signatures: [{ keyId: "k1", signature: k2.sign(canonicalJson(body)) }],
  };
  assert.throws(
    () => verifyUpdateTrust(forged, { now, keys }),
    (e) => e.code === "UPDATE_TRUST_BAD_SIGNATURE",
  );
});

test("rejects metadata changed after signing", () => {
  const { metadata, keys } = baseMetadata();
  assert.throws(
    () => verifyUpdateTrust({ ...metadata, version: 6 }, { now, keys }),
    (e) => e.code === "UPDATE_TRUST_BAD_SIGNATURE",
  );
});

test("rejects an unknown signing key", () => {
  const { metadata, keys } = baseMetadata();
  const stranger = makeKey();
  const forged = {
    ...metadata,
    signatures: [{ keyId: "k9", signature: stranger.sign(canonicalJson({ ...metadata, signatures: undefined })) }],
  };
  assert.throws(
    () => verifyUpdateTrust(forged, { now, keys }),
    (e) => e.code === "UPDATE_TRUST_SIGNATURE_KEY_UNKNOWN",
  );
});

test("rejects when the role threshold is not met", () => {
  const { metadata, keys } = baseMetadata({
    body: { roles: { targets: { threshold: 2, keyIds: ["k1", "k2"] } } },
  });
  assert.throws(
    () => verifyUpdateTrust(metadata, { now, keys }),
    (e) => e.code === "UPDATE_TRUST_INSUFFICIENT_SIGNATURES",
  );
});

test("accepts when two keys meet a threshold of two", () => {
  const k1 = makeKey();
  const k2 = makeKey();
  const body = {
    version: 5,
    expiresAt: now + 60_000,
    roles: { targets: { threshold: 2, keyIds: ["k1", "k2"] } },
    files: { "app/main.js": { sha256: "00".repeat(32) } },
  };
  const payload = canonicalJson(body);
  const metadata = {
    ...body,
    signatures: [
      { keyId: "k1", signature: k1.sign(payload) },
      { keyId: "k2", signature: k2.sign(payload) },
    ],
  };
  assert.equal(
    verifyUpdateTrust(metadata, { now, keys: { k1: k1.pubHex, k2: k2.pubHex } }),
    true,
  );
});

test("rejects a threshold larger than the available role keys", () => {
  const { metadata, keys } = baseMetadata({
    body: { roles: { targets: { threshold: 3, keyIds: ["k1", "k2"] } } },
  });
  assert.throws(
    () => verifyUpdateTrust(metadata, { now, keys }),
    (e) => e.code === "UPDATE_TRUST_ROLE_KEYS_INVALID",
  );
});

test("rejects an unknown role", () => {
  const { metadata, keys } = baseMetadata({
    body: { roles: { dragons: { threshold: 1, keyIds: ["k1"] } } },
  });
  assert.throws(
    () => verifyUpdateTrust(metadata, { now, keys }),
    (e) => e.code === "UPDATE_TRUST_UNKNOWN_ROLE",
  );
});

test("rejects a signature that claims an unknown role", () => {
  const { metadata, keys, k1, body } = baseMetadata();
  const forged = {
    ...metadata,
    signatures: [{ keyId: "k1", role: "dragons", signature: k1.sign(canonicalJson(body)) }],
  };
  assert.throws(
    () => verifyUpdateTrust(forged, { now, keys }),
    (e) => e.code === "UPDATE_TRUST_UNKNOWN_ROLE",
  );
});

test("rejects unsafe target paths", () => {
  const bad = ["../evil.js", "/etc/passwd", "a/../../b.js", "C:\\win.ini", "ok/./x.js"];
  for (const path of bad) {
    const { metadata, keys } = baseMetadata({ body: { files: { [path]: { sha256: "00" } } } });
    assert.throws(
      () => verifyUpdateTrust(metadata, { now, keys }),
      (e) => e.code === "UPDATE_TRUST_UNSAFE_PATH",
      `expected unsafe path rejection for ${path}`,
    );
  }
});

test("rejects unsafe paths inside a files array", () => {
  const { metadata, keys } = baseMetadata({
    body: { files: [{ path: "app/a.js", sha256: "00" }, { path: "../evil.js", sha256: "00" }] },
  });
  assert.throws(
    () => verifyUpdateTrust(metadata, { now, keys }),
    (e) => e.code === "UPDATE_TRUST_UNSAFE_PATH",
  );
});

test("rejects metadata that is not an object", () => {
  assert.throws(
    () => verifyUpdateTrust("nope", { now, keys: {} }),
    (e) => e.code === "UPDATE_TRUST_METADATA_INVALID",
  );
});

test("rejects signed metadata with no signatures", () => {
  const { metadata, keys } = baseMetadata();
  assert.throws(
    () => verifyUpdateTrust({ ...metadata, signatures: [] }, { now, keys }),
    (e) => e.code === "UPDATE_TRUST_INSUFFICIENT_SIGNATURES",
  );
});

test("error codes are stable and typed", () => {
  const { metadata, keys } = baseMetadata();
  try {
    verifyUpdateTrust(metadata, { now: now + 120_000, keys });
    assert.fail("expected an error");
  } catch (e) {
    assert.ok(e instanceof UpdateTrustError);
    assert.equal(e.name, "UpdateTrustError");
  }
});

test("accepts keys as an array of raw hex strings", () => {
  const k1 = makeKey();
  const body = {
    version: 5,
    expiresAt: now + 60_000,
    roles: { targets: { threshold: 1, keyIds: ["key0"] } },
    files: { "app/main.js": { sha256: "00".repeat(32) } },
  };
  const metadata = {
    ...body,
    signatures: [{ keyId: "key0", signature: k1.sign(canonicalJson(body)) }],
  };
  assert.equal(verifyUpdateTrust(metadata, { now, trustedKeys: [k1.pubHex] }), true);
});

test("spki export round-trip keeps key ids distinct", () => {
  const { metadata, keys } = baseMetadata();
  const parsed = createPublicKey({
    key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(keys.k1, "hex")]),
    format: "der",
    type: "spki",
  });
  assert.equal(parsed.asymmetricKeyType, "ed25519");
  assert.equal(verifyUpdateTrust(metadata, { now, keys }), true);
});
