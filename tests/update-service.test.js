import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as signBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import { UpdateService, UpdateServiceError } from "../node/update-service.js";
import { createHttpServer } from "../node/chain-node.js";
import { canonicalJson } from "../chain/crypto.js";

const now = 1_700_000_000_000;

function makeKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ type: "spki", format: "der" });
  const pubHex = Buffer.from(der).subarray(-32).toString("hex");
  return { pubHex, sign: (text) => signBytes(null, Buffer.from(text, "utf8"), privateKey).toString("hex") };
}

function baseMetadata(overrides = {}) {
  const k1 = makeKey();
  const k2 = makeKey();
  const body = {
    version: 5,
    expiresAt: now + 60_000,
    roles: { targets: { threshold: 1, keyIds: ["k1"] } },
    files: { "app/main.js": { sha256: "00".repeat(32) } },
    ...overrides.body,
  };
  const payload = canonicalJson(body);
  const metadata = { ...body, signatures: [{ keyId: "k1", signature: k1.sign(payload) }] };
  return { metadata, keys: { k1: k1.pubHex, k2: k2.pubHex }, k1, k2, body };
}

function tmpDir() {
  return mkdtempSync(join(tmpdir(), "updsvc-"));
}

test("successful verification persists accepted version, hash, and check time", async () => {
  const dir = tmpDir();
  try {
    const { metadata, keys } = baseMetadata();
    const svc = new UpdateService({ dataDir: dir, trustedKeys: keys });
    const res = await svc.check(metadata, { now });
    assert.equal(res.ok, true);
    assert.equal(res.version, 5);
    const st = svc.status();
    assert.equal(st.lastAcceptedVersion, 5);
    assert.equal(st.status, "ok");
    assert.equal(st.lastCheckAt, now);
    assert.equal(typeof st.lastMetadataHash, "string");
    // reload from disk
    const svc2 = new UpdateService({ dataDir: dir });
    svc2.load();
    assert.equal(svc2.status().lastAcceptedVersion, 5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rollback after restart: a lower/equal version is rejected", async () => {
  const dir = tmpDir();
  try {
    const { metadata, keys } = baseMetadata();
    const svc = new UpdateService({ dataDir: dir, trustedKeys: keys });
    await svc.check(metadata, { now });
    // reopen
    const svc2 = new UpdateService({ dataDir: dir, trustedKeys: keys });
    const { metadata: m2 } = baseMetadata({ body: { version: 5 } });
    // same version -> rollback
    await assert.rejects(
      () => svc2.check(m2, { now: now + 1000 }),
      (e) => e instanceof UpdateServiceError && e.code === "UPDATE_TRUST_ROLLBACK",
    );
    // version not advanced
    assert.equal(svc2.status().lastAcceptedVersion, 5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("expired metadata is rejected with UPDATE_TRUST_EXPIRED and state records error", async () => {
  const dir = tmpDir();
  try {
    const { metadata, keys } = baseMetadata();
    const svc = new UpdateService({ dataDir: dir, trustedKeys: keys });
    await assert.rejects(
      () => svc.check(metadata, { now: now + 120_000 }),
      (e) => e instanceof UpdateServiceError && e.code === "UPDATE_TRUST_EXPIRED",
    );
    assert.equal(svc.status().status, "error");
    assert.equal(svc.status().lastError, "UPDATE_TRUST_EXPIRED");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bad signature is rejected with UPDATE_TRUST_BAD_SIGNATURE", async () => {
  const dir = tmpDir();
  try {
    const { metadata, keys, k2, body } = baseMetadata();
    const forged = { ...metadata, signatures: [{ keyId: "k1", signature: k2.sign(canonicalJson(body)) }] };
    const svc = new UpdateService({ dataDir: dir, trustedKeys: keys });
    await assert.rejects(
      () => svc.check(forged, { now }),
      (e) => e instanceof UpdateServiceError && e.code === "UPDATE_TRUST_BAD_SIGNATURE",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("corrupt state file is rejected with a clear error", () => {
  const dir = tmpDir();
  try {
    const statePath = join(dir, "update-trust.json");
    mkdirSync(dir, { recursive: true });
    writeFileSync(statePath, "{not json", "utf8");
    const svc = new UpdateService({ statePath });
    assert.throws(
      () => svc.load(),
      (e) => e instanceof UpdateServiceError && e.code === "UPDATE_SERVICE_STATE_CORRUPT",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("HTTP GET /update/status returns small JSON", async () => {
  const dir = tmpDir();
  try {
    const { metadata, keys } = baseMetadata();
    const svc = new UpdateService({ dataDir: dir, trustedKeys: keys });
    await svc.check(metadata, { now });
    const node = { updateService: svc, updateStatus: () => svc.status(), status: () => ({ ok: true }) };
    const server = createHttpServer(node);
    await new Promise((resolve, reject) => {
      server.listen(0, "127.0.0.1", (err) => (err ? reject(err) : resolve()));
    });
    const port = server.address().port;
    const body = await new Promise((resolve, reject) => {
      http.get(`http://127.0.0.1:${port}/update/status`, (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => resolve({ status: res.statusCode, data }));
      }).on("error", reject);
    });
    server.close();
    assert.equal(body.status, 200);
    const json = JSON.parse(body.data);
    assert.equal(json.version, 5);
    assert.equal(json.status, "ok");
    assert.ok(typeof json.expiresAt === "number");
    assert.ok(typeof json.lastCheckAt === "number");
    // size sanity
    assert.ok(body.data.length < 500);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

