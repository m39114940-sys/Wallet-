import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { verifyCometBFTLightBlockUpdate } from "../cometbft-light-client.js";

const fixture = JSON.parse(
  await readFile(new URL("./fixtures/cometbft-light-client-v0.40.1.json", import.meta.url), "utf8"),
);

test("verifies the upstream CometBFT 0.40.1 light-client update vector", () => {
  const verdict = verifyCometBFTLightBlockUpdate(fixture);
  assert.equal(verdict.ok, true, JSON.stringify(verdict.error));
});

test("rejects a modified CometBFT commit signature", () => {
  const untrusted = structuredClone(fixture.untrusted);
  untrusted.signed_header.commit.signatures[0].signature = Buffer.alloc(64).toString("base64");

  const verdict = verifyCometBFTLightBlockUpdate({ ...fixture, untrusted });
  assert.equal(verdict.ok, false);
});

test("rejects a light block from a different chain", () => {
  const untrusted = structuredClone(fixture.untrusted);
  untrusted.signed_header.header.chain_id = "different-chain";

  const verdict = verifyCometBFTLightBlockUpdate({ ...fixture, untrusted });
  assert.equal(verdict.ok, false);
});

test("rejects a trusted header outside the configured trusting period", () => {
  const verdict = verifyCometBFTLightBlockUpdate({
    ...fixture,
    now: "2020-10-21T12:40:04.160328400Z",
  });
  assert.equal(verdict.ok, false);
});

test("requires an explicit valid light-client trust policy", () => {
  assert.throws(
    () => verifyCometBFTLightBlockUpdate({
      ...fixture,
      options: { ...fixture.options, trust_threshold: [0, 3] },
    }),
    /trust_threshold/,
  );
  assert.throws(
    () => verifyCometBFTLightBlockUpdate({
      ...fixture,
      options: { ...fixture.options, trusting_period: 0 },
    }),
    /trusting_period/,
  );
  assert.throws(
    () => verifyCometBFTLightBlockUpdate({
      ...fixture,
      options: { ...fixture.options, unexpected: true },
    }),
    /unknown field/,
  );
  assert.throws(
    () => verifyCometBFTLightBlockUpdate({
      ...fixture,
      now: "1970-01-01T00:00:04.160328400",
    }),
    /RFC3339/,
  );
  assert.throws(
    () => verifyCometBFTLightBlockUpdate({
      ...fixture,
      now: "2020-02-30T12:00:00Z",
    }),
    /RFC3339/,
  );
  assert.throws(
    () => verifyCometBFTLightBlockUpdate({
      ...fixture,
      now: "2020-01-01T24:00:00Z",
    }),
    /RFC3339/,
  );
  assert.throws(
    () => verifyCometBFTLightBlockUpdate({
      ...fixture,
      now: "2020-01-01T12:00:00+12:60",
    }),
    /RFC3339/,
  );
});
