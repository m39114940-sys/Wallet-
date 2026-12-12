import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { verifyCometBFTLightBlockUpdate } from "../cometbft-light-client.js";

const fixture = JSON.parse(
  await readFile(new URL("./fixtures/generated-lightblock.json", import.meta.url), "utf8"),
);

test("independently verifies real four-node CometBFT v0.40.1 LightBlocks from the Go network test", () => {
  const verdict = verifyCometBFTLightBlockUpdate(fixture);
  assert.equal(verdict.ok, true, JSON.stringify(verdict.error));
});

test("rejects a tampered signature in the Go-generated LightBlock pair", () => {
  const untrusted = structuredClone(fixture.untrusted);
  const signature = untrusted.signed_header.commit.signatures.find(
    (item) => item.block_id_flag === 2 && typeof item.signature === "string",
  );
  assert.ok(signature, "fixture must contain a commit signature");
  signature.signature = Buffer.alloc(64).toString("base64");

  const verdict = verifyCometBFTLightBlockUpdate({ ...fixture, untrusted });
  assert.equal(verdict.ok, false);
});
