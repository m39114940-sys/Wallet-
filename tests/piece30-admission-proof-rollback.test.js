import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode, createHttpServer } from "../node/node.js";
import { initNetwork } from "../node/tools.js";
import { solveAdmissionChallenge } from "../node/p2p-admission-solver.js";
import {
  ADMISSION_CHALLENGE_HEADER,
  ADMISSION_SOLUTION_HEADER,
} from "../node/p2p-request-admission.js";

const CHAIN = "snn-piece30-admission-rollback-test";

function request(port, { path, method = "GET", body = null, headers = {} }) {
  const payload = body === null ? null : Buffer.from(body, "utf8");
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      path,
      method,
      agent: false,
      headers: {
        ...(payload !== null ? { "content-type": "application/json", "content-length": payload.length } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let parsed = null;
        try { parsed = text ? JSON.parse(text) : null; } catch { /* keep null */ }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  return server.address().port;
}

async function close(server) {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(() => resolve()));
}

function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function startNode(dir, genesis) {
  const node = new ChainNode({
    dataDir: join(dir, "data"),
    genesis,
    validator: null,
    tlsIdentity: null,
    storage: "json",
  });
  await node.init();
  const server = createHttpServer(node);
  const port = await listen(server);
  return { node, server, port };
}

async function consumeProof(port, body) {
  const bytes = Buffer.from(body, "utf8");
  const challengeResponse = await request(port, {
    path: "/admission/challenge",
    method: "POST",
    body: JSON.stringify({ purpose: "chain-sync-v1", payloadDigest: digest(bytes) }),
  });
  assert.equal(challengeResponse.status, 200);
  const proof = await solveAdmissionChallenge(challengeResponse.body);
  const headers = {
    [ADMISSION_CHALLENGE_HEADER]: Buffer.from(JSON.stringify(challengeResponse.body), "utf8").toString("base64url"),
    [ADMISSION_SOLUTION_HEADER]: proof.solutionNonce,
  };
  const response = await request(port, { path: "/sync", method: "POST", body, headers });
  return { response, headers };
}

test("P30 admission: a rolled-back durable proof ledger refuses ChainNode startup with ADMISSION_LEDGER_ROLLBACK and leaves the restored files untouched", async () => {
  const dir = mkdtempSync(join(tmpdir(), "piece30-admission-rollback-"));
  const dataDir = join(dir, "data");
  const ledgerPath = join(dataDir, "p2p-admission-replay.log");
  const sidecarPath = `${ledgerPath}.highwater.json`;
  const body = JSON.stringify({ url: "https://127.0.0.1:1" });
  let started;
  try {
    const { genesis } = await initNetwork(join(dir, "network"), CHAIN, [], { count: 1 });
    started = await startNode(dir, genesis);
    const first = await consumeProof(started.port, body);
    assert.equal(first.response.status, 400);
    assert.equal(first.response.body?.code, "PEER_NOT_ALLOWED");
    assert.equal(started.node.admissionReplayLedger.size, 1);
    const oldLedger = readFileSync(ledgerPath, "utf8");
    await close(started.server);
    await started.node.close();
    started = null;

    started = await startNode(dir, genesis);
    const second = await consumeProof(started.port, body);
    assert.equal(second.response.status, 400);
    assert.equal(second.response.body?.code, "PEER_NOT_ALLOWED");
    assert.equal(started.node.admissionReplayLedger.size, 2);
    const newSidecar = readFileSync(sidecarPath, "utf8");
    await close(started.server);
    await started.node.close();
    started = null;

    // Attacker restores the older proof ledger while the newer sidecar survives.
    writeFileSync(ledgerPath, oldLedger, { mode: 0o600 });
    const refused = new ChainNode({
      dataDir,
      genesis,
      validator: null,
      tlsIdentity: null,
      storage: "json",
    });
    await assert.rejects(
      refused.init(),
      (error) => error.code === "ADMISSION_LEDGER_ROLLBACK",
    );
    assert.equal(refused.initialized, false);
    assert.equal(refused.admissionReplayLedger, null);
    assert.equal(readFileSync(ledgerPath, "utf8"), oldLedger);
    assert.equal(readFileSync(sidecarPath, "utf8"), newSidecar);
    assert.equal(existsSync(join(dataDir, "p2p-admission-replay.log.lock")), false);
  } finally {
    if (started) {
      await close(started.server);
      await started.node.close();
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
