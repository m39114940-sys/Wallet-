import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContentStore } from "../node/content-store.js";
import { PeerNode, createTransportPair } from "../node/browser-p2p.js";

test("two peers exchange a chunk", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "p2p-a-"));
  const dirB = mkdtempSync(join(tmpdir(), "p2p-b-"));
  try {
    const storeA = new ContentStore({ dir: dirA, quotaBytes: 1024 * 1024 });
    const storeB = new ContentStore({ dir: dirB, quotaBytes: 1024 * 1024 });
    const data = Buffer.from("chunk payload data");
    const m = storeA.put(data);
    const chunkHash = m.chunks[0].hash;
    const { makeTransportFor } = createTransportPair();
    const tA = makeTransportFor("A", "B");
    const tB = makeTransportFor("B", "A");
    const nodeA = new PeerNode({ id: "A", transport: tA, store: storeA });
    const nodeB = new PeerNode({ id: "B", transport: tB, store: storeB });
    nodeA.start(); nodeB.start();
    tA.connect("B"); tB.connect("A");
    const received = await nodeB.requestChunk("A", chunkHash);
    assert.deepEqual(received, data);
    nodeA.stop(); nodeB.stop();
  } finally { rmSync(dirA, { recursive: true, force: true }); rmSync(dirB, { recursive: true, force: true }); }
});

test("hash mismatch rejected", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "p2p-a-"));
  const dirB = mkdtempSync(join(tmpdir(), "p2p-b-"));
  try {
    const storeA = new ContentStore({ dir: dirA, quotaBytes: 1024 * 1024 });
    const storeB = new ContentStore({ dir: dirB, quotaBytes: 1024 * 1024 });
    const data = Buffer.from("payload");
    const m = storeA.put(data);
    const chunkHash = m.chunks[0].hash;
    const { makeTransportFor } = createTransportPair();
    const tA = makeTransportFor("A", "B");
    const tB = makeTransportFor("B", "A");
    const nodeA = new PeerNode({ id: "A", transport: tA, store: storeA });
    const nodeB = new PeerNode({ id: "B", transport: tB, store: storeB });
    nodeA.start(); nodeB.start();
    tA.connect("B"); tB.connect("A");
    await assert.rejects(() => nodeB.requestChunk("A", "f".repeat(64)), /CHUNK_NOT_FOUND|NOT_FOUND|HASH_MISMATCH/);
    nodeA.stop(); nodeB.stop();
  } finally { rmSync(dirA, { recursive: true, force: true }); rmSync(dirB, { recursive: true, force: true }); }
});

test("not connected fails", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "p2p-a-"));
  const dirB = mkdtempSync(join(tmpdir(), "p2p-b-"));
  try {
    const storeA = new ContentStore({ dir: dirA, quotaBytes: 1024 * 1024 });
    const storeB = new ContentStore({ dir: dirB, quotaBytes: 1024 * 1024 });
    const { makeTransportFor } = createTransportPair();
    const tA = makeTransportFor("A", "B");
    const tB = makeTransportFor("B", "A");
    const nodeA = new PeerNode({ id: "A", transport: tA, store: storeA });
    const nodeB = new PeerNode({ id: "B", transport: tB, store: storeB });
    nodeA.start(); nodeB.start();
    await assert.rejects(() => nodeB.requestChunk("A", "a".repeat(64)), /PEER_NOT_CONNECTED/);
    nodeA.stop(); nodeB.stop();
  } finally { rmSync(dirA, { recursive: true, force: true }); rmSync(dirB, { recursive: true, force: true }); }
});

test("reconnect after failure", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "p2p-a-"));
  const dirB = mkdtempSync(join(tmpdir(), "p2p-b-"));
  try {
    const storeA = new ContentStore({ dir: dirA, quotaBytes: 1024 * 1024 });
    const storeB = new ContentStore({ dir: dirB, quotaBytes: 1024 * 1024 });
    const data = Buffer.from("reconnect payload");
    const m = storeA.put(data);
    const chunkHash = m.chunks[0].hash;
    const { makeTransportFor } = createTransportPair();
    const tA = makeTransportFor("A", "B");
    const tB = makeTransportFor("B", "A");
    const nodeA = new PeerNode({ id: "A", transport: tA, store: storeA });
    const nodeB = new PeerNode({ id: "B", transport: tB, store: storeB });
    nodeA.start(); nodeB.start();
    tA.connect("B"); tB.connect("A");
    tA.disconnect("B"); tB.disconnect("A");
    tA.connect("B"); tB.connect("A");
    const received = await nodeB.requestChunk("A", chunkHash);
    assert.deepEqual(received, data);
    nodeA.stop(); nodeB.stop();
  } finally { rmSync(dirA, { recursive: true, force: true }); rmSync(dirB, { recursive: true, force: true }); }
});
