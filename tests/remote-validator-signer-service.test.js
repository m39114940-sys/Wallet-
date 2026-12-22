import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signText } from "../chain/crypto.js";
import { createSignerRequest } from "../node/validator-signer-protocol.js";
import { ValidatorSignerJournal } from "../node/validator-signer-journal.js";
import {
  RemoteValidatorSignerService,
} from "../node/remote-validator-signer-service.js";

function identity() {
  const pair = generateKeyPairSync("ed25519");
  const publicKey = pair.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex");
  const privateKeyDer = pair.privateKey.export({ type: "pkcs8", format: "der" }).toString("hex");
  return { publicKey, privateKeyDer };
}

function requestFor(publicKey) {
  return createSignerRequest({
    chainId: "snn-remote-signer-test",
    validator: publicKey,
    height: 1,
    round: 0,
    operation: "prevote",
    targetHash: "a".repeat(64),
  });
}

test("service authorizes the TLS client fingerprint and signs only its bound identity", async () => {
  const key = identity();
  const fingerprint = "b".repeat(64);
  const journal = { sign: (message) => signText(key.privateKeyDer, message) };
  const service = new RemoteValidatorSignerService({
    authorizations: [{ clientFingerprint: fingerprint, chainId: "snn-remote-signer-test", validator: key.publicKey, journal }],
  });
  const request = requestFor(key.publicKey);
  const response = await service.sign({ clientFingerprint: fingerprint, request });
  assert.equal(response.requestId, request.requestId);
  assert.equal(response.validator, key.publicKey);
  assert.equal(response.outcome, "signed");
  await service.close();
});

test("unknown client certificates and mismatched validator identities are rejected", async () => {
  const key = identity();
  const fingerprint = "b".repeat(64);
  const service = new RemoteValidatorSignerService({
    authorizations: [{
      clientFingerprint: fingerprint,
      chainId: "snn-remote-signer-test",
      validator: key.publicKey,
      journal: { sign: (message) => signText(key.privateKeyDer, message) },
    }],
  });
  await assert.rejects(
    service.sign({ clientFingerprint: "c".repeat(64), request: requestFor(key.publicKey) }),
    { code: "SIGNER_CLIENT_UNAUTHORIZED" },
  );
  const other = identity();
  await assert.rejects(
    service.sign({ clientFingerprint: fingerprint, request: requestFor(other.publicKey) }),
    { code: "SIGNER_ENVELOPE_INVALID" },
  );
  await service.close();
});

test("per-client pending work is bounded and service shutdown rejects new work", async () => {
  const key = identity();
  const fingerprint = "b".repeat(64);
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const journal = {
    async sign(message) {
      await blocked;
      return signText(key.privateKeyDer, message);
    },
  };
  const service = new RemoteValidatorSignerService({
    maxPendingPerClient: 1,
    authorizations: [{ clientFingerprint: fingerprint, chainId: "snn-remote-signer-test", validator: key.publicKey, journal }],
  });
  const pending = service.sign({ clientFingerprint: fingerprint, request: requestFor(key.publicKey) });
  await assert.rejects(
    service.sign({ clientFingerprint: fingerprint, request: requestFor(key.publicKey) }),
    { code: "SIGNER_OVERLOADED" },
  );
  release();
  await pending;
  await service.close();
  await assert.rejects(
    service.sign({ clientFingerprint: fingerprint, request: requestFor(key.publicKey) }),
    { code: "SIGNER_SERVICE_CLOSED" },
  );
});

test("invalid backend signatures fail closed", async () => {
  const key = identity();
  const fingerprint = "b".repeat(64);
  const service = new RemoteValidatorSignerService({
    authorizations: [{
      clientFingerprint: fingerprint,
      chainId: "snn-remote-signer-test",
      validator: key.publicKey,
      journal: { sign: async () => "d".repeat(128) },
    }],
  });
  await assert.rejects(
    service.sign({ clientFingerprint: fingerprint, request: requestFor(key.publicKey) }),
    { code: "SIGNER_BACKEND_SIGNATURE_INVALID" },
  );
  await service.close();
});


test("global pending work is bounded across authorized clients", async () => {
  const first = identity();
  const second = identity();
  const firstFingerprint = "b".repeat(64);
  const secondFingerprint = "c".repeat(64);
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const journalFor = (key) => ({
    async sign(message) {
      await blocked;
      return signText(key.privateKeyDer, message);
    },
  });
  const service = new RemoteValidatorSignerService({
    maxPendingPerClient: 2,
    maxPendingTotal: 1,
    authorizations: [
      { clientFingerprint: firstFingerprint, chainId: "snn-remote-signer-test", validator: first.publicKey, journal: journalFor(first) },
      { clientFingerprint: secondFingerprint, chainId: "snn-remote-signer-test", validator: second.publicKey, journal: journalFor(second) },
    ],
  });
  const pending = service.sign({ clientFingerprint: firstFingerprint, request: requestFor(first.publicKey) });
  await assert.rejects(
    service.sign({ clientFingerprint: secondFingerprint, request: requestFor(second.publicKey) }),
    { code: "SIGNER_OVERLOADED" },
  );
  release();
  await pending;
  await service.close();
});


test("remote signer service preserves anti-equivocation across durable journal restart", async () => {
  const key = identity();
  const fingerprint = "b".repeat(64);
  const dataDir = mkdtempSync(join(tmpdir(), "snn-remote-signer-journal-"));
  const chainId = "snn-remote-signer-test";
  const authorization = () => {
    const journal = new ValidatorSignerJournal({
      dataDir,
      chainId,
      publicKey: key.publicKey,
      privateKeyDer: key.privateKeyDer,
    });
    return {
      journal,
      service: new RemoteValidatorSignerService({
        authorizations: [{ clientFingerprint: fingerprint, chainId, validator: key.publicKey, journal }],
      }),
    };
  };

  let runtime = authorization();
  try {
    const request = requestFor(key.publicKey);
    const first = await runtime.service.sign({ clientFingerprint: fingerprint, request });
    assert.equal(first.requestId, request.requestId);
    await runtime.service.close();

    runtime = authorization();
    const replay = await runtime.service.sign({ clientFingerprint: fingerprint, request });
    assert.equal(replay.signature, first.signature);

    const conflicting = createSignerRequest({
      chainId,
      validator: key.publicKey,
      height: 1,
      round: 0,
      operation: "prevote",
      targetHash: "c".repeat(64),
    });
    await assert.rejects(
      runtime.service.sign({ clientFingerprint: fingerprint, request: conflicting }),
      { code: "SIGNER_BACKEND_FAILURE" },
    );
  } finally {
    await runtime.service.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});


test("authenticated signer history pages are deterministic and bound to one journal snapshot", async () => {
  const key = identity();
  const fingerprint = "b".repeat(64);
  const dataDir = mkdtempSync(join(tmpdir(), "snn-signer-history-"));
  const journal = new ValidatorSignerJournal({
    dataDir,
    chainId: "snn-remote-signer-test",
    publicKey: key.publicKey,
    privateKeyDer: key.privateKeyDer,
  });
  const service = new RemoteValidatorSignerService({
    authorizations: [{
      clientFingerprint: fingerprint,
      chainId: "snn-remote-signer-test",
      validator: key.publicKey,
      journal,
    }],
  });
  try {
    await service.sign({ clientFingerprint: fingerprint, request: requestFor(key.publicKey) });
    const second = createSignerRequest({
      chainId: "snn-remote-signer-test",
      validator: key.publicKey,
      height: 1,
      round: 0,
      operation: "precommit",
      targetHash: "a".repeat(64),
    });
    await service.sign({ clientFingerprint: fingerprint, request: second });

    const challenge = "d".repeat(64);
    const first = service.history({
      clientFingerprint: fingerprint,
      request: { challenge, maxRecords: 1 },
    });
    assert.equal(first.challenge, challenge);
    assert.equal(first.chainId, "snn-remote-signer-test");
    assert.equal(first.validator, key.publicKey);
    assert.equal(first.recordCount, 2);
    assert.equal(first.offset, 0);
    assert.equal(first.returnedCount, 1);
    assert.equal(first.complete, false);
    assert.equal(typeof first.nextCursor, "string");
    assert.equal(first.freshness, "unproven-local");
    assert.match(first.stateDigest, /^[0-9a-f]{64}$/);

    const last = service.history({
      clientFingerprint: fingerprint,
      request: { challenge, maxRecords: 1, cursor: first.nextCursor },
    });
    assert.equal(last.offset, 1);
    assert.equal(last.returnedCount, 1);
    assert.equal(last.complete, true);
    assert.equal(last.nextCursor, null);
    assert.deepEqual(
      [...first.records, ...last.records].map((record) => record.envelope.operation),
      ["precommit", "prevote"],
    );
    assert.equal(last.stateDigest, first.stateDigest);

    const complete = service.history({
      clientFingerprint: fingerprint,
      request: { challenge, maxRecords: 2 },
    });
    assert.equal(complete.complete, true);
    assert.equal(complete.returnedCount, 2);
    assert.deepEqual(complete.records, [...first.records, ...last.records]);
    const repeated = service.history({
      clientFingerprint: fingerprint,
      request: { challenge, maxRecords: 2 },
    });
    assert.deepEqual(repeated.records, complete.records);
    assert.equal(repeated.stateDigest, complete.stateDigest);

    assert.throws(
      () => service.history({ clientFingerprint: fingerprint, request: { challenge, maxRecords: 1, cursor: "not-a-cursor" } }),
      { code: "SIGNER_HISTORY_CURSOR_INVALID" },
    );
    assert.throws(
      () => service.history({ clientFingerprint: fingerprint, request: { challenge, maxRecords: 0 } }),
      { code: "SIGNER_HISTORY_REQUEST_INVALID" },
    );
    assert.throws(
      () => service.history({ clientFingerprint: "c".repeat(64), request: { challenge, maxRecords: 2 } }),
      { code: "SIGNER_CLIENT_UNAUTHORIZED" },
    );

    const third = createSignerRequest({
      chainId: "snn-remote-signer-test",
      validator: key.publicKey,
      height: 2,
      round: 0,
      operation: "prevote",
      targetHash: "e".repeat(64),
    });
    const staleFirst = service.history({
      clientFingerprint: fingerprint,
      request: { challenge, maxRecords: 1 },
    });
    await service.sign({ clientFingerprint: fingerprint, request: third });
    assert.throws(
      () => service.history({
        clientFingerprint: fingerprint,
        request: { challenge, maxRecords: 1, cursor: staleFirst.nextCursor },
      }),
      { code: "SIGNER_HISTORY_SNAPSHOT_CHANGED" },
      "a continuation must not mix records after the journal changes",
    );
  } finally {
    await service.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});


test("legacy remote signer service refuses to start in production", () => {
  const key = identity();
  const fingerprint = "b".repeat(64);
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    assert.throws(
      () => new RemoteValidatorSignerService({
        authorizations: [{
          clientFingerprint: fingerprint,
          chainId: "snn-remote-signer-test",
          validator: key.publicKey,
          journal: { sign: (message) => signText(key.privateKeyDer, message) },
        }],
      }),
      /SIGNER_WITNESS_V2_RUNTIME_REQUIRED/,
    );
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  }
});
