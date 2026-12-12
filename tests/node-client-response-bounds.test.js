import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchNodeStatus, NodeApiError } from "../js/node-client.js";

const encoder = new TextEncoder();
const validStatus = JSON.stringify({
  chainId: "snn-test",
  height: 7,
  tipHash: "a".repeat(64),
  feeUnits: "0",
});

test("node client keeps its deadline active until the response body is consumed", async () => {
  const fetchFn = async (_url, { signal }) => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('{"chainId":'));
      signal.addEventListener("abort", () => controller.error(new Error("aborted")), { once: true });
    },
  }), { headers: { "content-type": "application/json" } });

  await assert.rejects(
    fetchNodeStatus(fetchFn, { timeoutMs: 25 }),
    (error) => error instanceof NodeApiError && error.code === "NODE_UNREACHABLE",
  );
});

test("node client rejects a response body above its byte limit", async () => {
  const fetchFn = async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(64 * 1024 + 1));
      controller.close();
    },
  }), { headers: { "content-type": "application/json" } });

  await assert.rejects(
    fetchNodeStatus(fetchFn),
    (error) => error instanceof NodeApiError && error.code === "NODE_BAD_RESPONSE",
  );
});

test("node client rejects malformed UTF-8 response bodies", async () => {
  const fetchFn = async () => new Response(new Uint8Array([0xff, 0xfe]), {
    headers: { "content-type": "application/json" },
  });
  await assert.rejects(
    fetchNodeStatus(fetchFn),
    (error) => error instanceof NodeApiError && error.code === "NODE_BAD_RESPONSE",
  );
});

test("node client accepts a bounded complete JSON response", async () => {
  const fetchFn = async () => new Response(validStatus, {
    headers: { "content-type": "application/json" },
  });
  const status = await fetchNodeStatus(fetchFn);
  assert.equal(status.chainId, "snn-test");
  assert.equal(status.height, 7);
  assert.equal(status.feeUnits, 0n);
});
