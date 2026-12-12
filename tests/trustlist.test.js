// Operator trust list: entries bind a node identity to its TLS fingerprint and are validated strictly.
import { test } from "node:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { loadTrustList, parseTrustList, TrustListError, MAX_TRUST_ENTRIES } from "../node/trustlist.js";
import { createNodeIdentity } from "../node/identity.js";

const FP = "ab".repeat(32);

test("a well-formed entry is accepted and keyed by node id", async () => {
  const id = await createNodeIdentity();
  const map = parseTrustList([{ nodeId: id.nodeId, publicKey: id.publicKey, tlsFingerprint: FP }]);
  assert.deepEqual(map.get(id.nodeId), { publicKey: id.publicKey, tlsFingerprint: FP, url: null });
});

test("an optional https address is kept normalised, and a non-https one is refused", async () => {
  const id = await createNodeIdentity();
  const map = parseTrustList([{ nodeId: id.nodeId, publicKey: id.publicKey, tlsFingerprint: FP, url: "https://Peer.example:8443/" }]);
  assert.equal(map.get(id.nodeId).url, "https://peer.example:8443");
  assert.throws(() => parseTrustList([{ nodeId: id.nodeId, publicKey: id.publicKey, tlsFingerprint: FP, url: "http://x.example" }]), { code: "BAD_URL" });
});

test("a node id that does not match its public key is refused", async () => {
  const id = await createNodeIdentity();
  const other = await createNodeIdentity();
  assert.throws(
    () => parseTrustList([{ nodeId: other.nodeId, publicKey: id.publicKey, tlsFingerprint: FP }]),
    { code: "ID_MISMATCH" },
  );
});

test("malformed fingerprints and keys are refused", async () => {
  const id = await createNodeIdentity();
  assert.throws(() => parseTrustList([{ nodeId: id.nodeId, publicKey: id.publicKey, tlsFingerprint: "AB".repeat(32) }]), { code: "BAD_FINGERPRINT" });
  assert.throws(() => parseTrustList([{ nodeId: id.nodeId, publicKey: "xyz", tlsFingerprint: FP }]), { code: "BAD_KEY" });
  assert.throws(() => parseTrustList([{ nodeId: id.nodeId, publicKey: "a".repeat(128), tlsFingerprint: FP }]), { code: "BAD_KEY" });
});

test("duplicate entries and oversized lists are refused", async () => {
  const id = await createNodeIdentity();
  const entry = { nodeId: id.nodeId, publicKey: id.publicKey, tlsFingerprint: FP };
  assert.throws(() => parseTrustList([entry, entry]), { code: "DUPLICATE" });
  assert.throws(() => parseTrustList(new Array(MAX_TRUST_ENTRIES + 1).fill(entry)), { code: "TOO_LONG" });
  assert.throws(() => parseTrustList({}), TrustListError);
});


test("loading a trust list rejects symlinks and oversized files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-trust-"));
  try {
    const target = join(dir, "target.json");
    const link = join(dir, "trust.json");
    writeFileSync(target, "[]");
    symlinkSync(target, link);
    assert.throws(() => loadTrustList(link), { code: "BAD_FILE" });

    const large = join(dir, "large.json");
    writeFileSync(large, " ".repeat(256 * 1024 + 1));
    assert.throws(() => loadTrustList(large), { code: "BAD_FILE" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loading a valid trust list reads and validates its entries", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-trust-"));
  try {
    const id = await createNodeIdentity();
    const path = join(dir, "trust.json");
    writeFileSync(path, JSON.stringify([{ nodeId: id.nodeId, publicKey: id.publicKey, tlsFingerprint: FP }]));
    const loaded = loadTrustList(path);
    assert.deepEqual(loaded.get(id.nodeId), { publicKey: id.publicKey, tlsFingerprint: FP, url: null });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test("loading a trust list rejects invalid UTF-8 and a UTF-8 BOM", () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-trust-"));
  try {
    const path = join(dir, "trust.json");
    writeFileSync(path, Buffer.from([0x5b, 0xff, 0x5d]));
    assert.throws(() => loadTrustList(path), { code: "BAD_FILE" });
    writeFileSync(path, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("[]")]));
    assert.throws(() => loadTrustList(path), { code: "BAD_FILE" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
