import test from "node:test";
import assert from "node:assert/strict";
import { createRemoteWitnessAuthorityStateClient } from "../node/witness-authority-state-client.js";

const requestBody = {
  challenge: "a".repeat(64),
  chainId: "snn-client-test",
  validatorPublicKey: "b".repeat(64),
  signerInstanceId: "signer-client-01",
  consensusHeight: 5,
  consensusRound: 0,
  consensusOperationType: "prevote",
  operationId: "c".repeat(64),
  requestDigest: "d".repeat(64),
};
const clientIdentity = { key: "private-key-pem", cert: "client-cert-pem" };
const serverFingerprint = "e".repeat(64);
const signedStatement = { payload: { authorityId: "authority-1" }, signature: "f".repeat(128) };

test("remote state client sends exact request through pinned mTLS endpoint", async () => {
  let observed;
  const client = createRemoteWitnessAuthorityStateClient({
    endpoint: "https://witness.example",
    clientIdentity,
    serverFingerprint,
    request: async (value) => {
      observed = value;
      return { status: 200, body: signedStatement };
    },
  });
  const result = await client.state(requestBody);
  assert.equal(observed.path, "/v1/authority/state");
  assert.equal(observed.method, "POST");
  assert.equal(observed.url, "https://witness.example");
  assert.deepEqual(observed.body, requestBody);
  assert.equal(Object.hasOwn(observed.body, "identity"), false);
  assert.deepEqual([...observed.pins], [serverFingerprint]);
  assert.equal(observed.identity, clientIdentity);
  assert.deepEqual(result, signedStatement);
  assert.equal(Object.isFrozen(result), true);
  assert.equal(Object.isFrozen(result.payload), true);
});

test("remote state client rejects malformed request before network access", async () => {
  let calls = 0;
  const client = createRemoteWitnessAuthorityStateClient({
    endpoint: "https://witness.example",
    clientIdentity,
    serverFingerprint,
    request: async () => { calls += 1; return { status: 200, body: signedStatement }; },
  });
  await assert.rejects(client.state({ ...requestBody, challenge: "bad" }),
    (error) => error.code === "WITNESS_AUTHORITY_STATE_REQUEST_INVALID");
  assert.equal(calls, 0);
});

test("remote state client distinguishes authority primary unavailability and authorization failure", async () => {
  for (const [code, expected] of [
    ["WITNESS_SEQUENCE_PRIMARY_UNAVAILABLE", "WITNESS_SEQUENCE_PRIMARY_UNAVAILABLE"],
    ["WITNESS_AUTHORITY_UNAUTHORIZED", "WITNESS_AUTHORITY_UNAUTHORIZED"],
  ]) {
    const client = createRemoteWitnessAuthorityStateClient({
      endpoint: "https://witness.example",
      clientIdentity,
      serverFingerprint,
      request: async () => ({ status: 503, body: { error: code } }),
    });
    await assert.rejects(client.state(requestBody), (error) => error.code === expected);
  }
});

test("remote state client rejects malformed signed response and transport failures", async () => {
  const malformed = createRemoteWitnessAuthorityStateClient({
    endpoint: "https://witness.example", clientIdentity, serverFingerprint,
    request: async () => ({ status: 200, body: { ...signedStatement, unexpected: true } }),
  });
  await assert.rejects(malformed.state(requestBody),
    (error) => error.code === "WITNESS_AUTHORITY_STATE_RESPONSE_INVALID");

  const unavailable = createRemoteWitnessAuthorityStateClient({
    endpoint: "https://witness.example", clientIdentity, serverFingerprint,
    request: async () => { const error = new Error("socket timeout"); error.code = "TIMEOUT"; throw error; },
  });
  await assert.rejects(unavailable.state(requestBody),
    (error) => error.code === "WITNESS_UNAVAILABLE");

  const pinFailure = createRemoteWitnessAuthorityStateClient({
    endpoint: "https://witness.example", clientIdentity, serverFingerprint,
    request: async () => { const error = new Error("pin mismatch"); error.code = "TLS_PIN_MISMATCH"; throw error; },
  });
  await assert.rejects(pinFailure.state(requestBody),
    (error) => error.code === "WITNESS_AUTHORITY_TLS_PIN_MISMATCH");
});

test("remote state client requires HTTPS, client credentials, and pinned server identity", () => {
  assert.throws(() => createRemoteWitnessAuthorityStateClient({
    endpoint: "http://witness.example", clientIdentity, serverFingerprint,
  }));
  assert.throws(() => createRemoteWitnessAuthorityStateClient({
    endpoint: "https://witness.example", clientIdentity: null, serverFingerprint,
  }));
  assert.throws(() => createRemoteWitnessAuthorityStateClient({
    endpoint: "https://witness.example", clientIdentity, serverFingerprint: "bad",
  }));
});
