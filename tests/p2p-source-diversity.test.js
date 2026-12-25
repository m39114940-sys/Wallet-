import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PeerBook } from "../node/peerbook.js";
import { ChainNode } from "../node/node.js";
import {
  PEER_SOURCE_LIMIT_DEFAULTS,
  PEER_SOURCE_LIMIT_BOUNDS,
  normalizePeerSourceLimits,
  peerSourceKeyForUrl,
  peerSourceKeyForAddress,
  selectDiverseTargets,
} from "../node/p2p-source-diversity.js";

const CLI = fileURLToPath(new URL("../node/cli.js", import.meta.url));

function urlFor(ip, port = 8443) {
  return `https://${ip}:${port}`;
}

test("source diversity config has safe defaults and rejects invalid or disabling values", () => {
  const defaults = normalizePeerSourceLimits();
  assert.deepEqual(defaults, PEER_SOURCE_LIMIT_DEFAULTS);
  assert.equal(Object.isFrozen(defaults), true);
  assert.equal(defaults.maxOutboundTargetsPerSource < 64, true);
  assert.equal(defaults.maxActivePeersPerSource < 16, true);

  const raised = normalizePeerSourceLimits({ maxOutboundTargetsPerSource: 6 });
  assert.equal(raised.maxOutboundTargetsPerSource, 6);
  assert.equal(raised.maxInboundPeersPerSource, defaults.maxInboundPeersPerSource);

  for (const bad of [
    { maxOutboundTargetsPerSource: 0 },
    { maxOutboundTargetsPerSource: -1 },
    { maxInboundPeersPerSource: 1.5 },
    { maxActivePeersPerSource: PEER_SOURCE_LIMIT_BOUNDS.maxActivePeersPerSource + 1 },
    { maxCandidatesPerSubnet: "8" },
    { disabled: true },
  ]) {
    assert.throws(() => normalizePeerSourceLimits(bad), { code: "P2P_SOURCE_CONFIG_INVALID" });
  }
  assert.throws(() => normalizePeerSourceLimits([]), { code: "P2P_SOURCE_CONFIG_INVALID" });
  const getter = {};
  Object.defineProperty(getter, "maxInboundPeersPerSource", { enumerable: true, get: () => 2 });
  assert.throws(() => normalizePeerSourceLimits(getter), { code: "P2P_SOURCE_CONFIG_INVALID" });
});

test("source grouping uses /24 for IPv4, /48 for IPv6, and exact host for DNS names", () => {
  assert.equal(peerSourceKeyForUrl(urlFor("10.0.0.1")), peerSourceKeyForUrl(urlFor("10.0.0.99", 9443)));
  assert.notEqual(peerSourceKeyForUrl(urlFor("10.0.0.1")), peerSourceKeyForUrl(urlFor("10.0.1.1")));
  assert.equal(peerSourceKeyForUrl("https://[2001:db8:1::1]"), peerSourceKeyForUrl("https://[2001:db8:1::99]"));
  assert.notEqual(peerSourceKeyForUrl("https://[2001:db8:1::1]"), peerSourceKeyForUrl("https://[2001:db8:2::1]"));
  assert.notEqual(peerSourceKeyForUrl("https://a.example"), peerSourceKeyForUrl("https://b.example"));
  assert.equal(peerSourceKeyForAddress("10.0.0.7"), peerSourceKeyForUrl(urlFor("10.0.0.42")));
});

test("diverse target selection caps one source and interleaves other sources", () => {
  const flood = Array.from({ length: 6 }, (_, index) => urlFor(`10.0.0.${index + 1}`));
  const other = [urlFor("10.0.1.10"), urlFor("10.0.2.10")];
  const selected = selectDiverseTargets([...flood, ...other], { maxPerSource: 2 });
  assert.equal(selected.filter((url) => peerSourceKeyForUrl(url) === peerSourceKeyForUrl(urlFor("10.0.0.1"))).length, 2);
  assert.ok(selected.includes(other[0]));
  assert.ok(selected.includes(other[1]));
  assert.equal(selected.length, 4);
  assert.ok(selected.indexOf(other[0]) <= 1, "another source appears in the first rotation positions");
  assert.throws(() => selectDiverseTargets([], { maxPerSource: 0 }), { code: "P2P_SOURCE_CONFIG_INVALID" });
});

test("candidate subnet cap bounds one subnet even when gossip sources differ", () => {
  const book = new PeerBook({
    trusted: new Map(),
    maxCandidates: 50,
    maxCandidatesPerSource: 8,
    maxCandidatesPerSubnet: 3,
  });
  for (let i = 1; i <= 10; i += 1) {
    book.learn([urlFor(`10.0.0.${i}`)], `https://source-${i}.example`);
  }
  assert.equal(book.candidateUrls().length, 3);
  assert.equal(book.learn([urlFor("10.0.1.1")], "https://source-other.example"), 1);
  assert.equal(book.candidateUrls().length, 4);
});

test("active peer cap refuses a flooded source and releases capacity on drop", () => {
  const trusted = new Map(Array.from({ length: 8 }, (_, i) => [`node-${i}`, "key"]));
  const book = new PeerBook({
    trusted,
    maxActive: 10,
    maxActivePerSource: 2,
  });
  book.admit(urlFor("10.0.0.1"), "node-0");
  book.admit(urlFor("10.0.0.2"), "node-1");
  assert.throws(
    () => book.admit(urlFor("10.0.0.3"), "node-2"),
    { code: "P2P_SOURCE_ACTIVE_LIMIT" },
  );
  assert.deepEqual(book.activeUrls(), [urlFor("10.0.0.1"), urlFor("10.0.0.2")]);
  book.admit(urlFor("10.0.1.1"), "node-3");
  assert.equal(book.isActive(urlFor("10.0.1.1")), true);
  book.drop(urlFor("10.0.0.1"));
  book.admit(urlFor("10.0.0.3"), "node-2");
  assert.equal(book.isActive(urlFor("10.0.0.3")), true);
});

test("active peer cap also counts the gossip source metadata from peer discovery", () => {
  const trusted = new Map([["node-a", "key"], ["node-b", "key"]]);
  const book = new PeerBook({
    trusted,
    maxCandidates: 10,
    maxCandidatesPerSource: 8,
    maxCandidatesPerSubnet: 8,
    maxActive: 10,
    maxActivePerSource: 1,
  });
  const source = "https://gossip-source.example";
  assert.equal(book.learn([urlFor("10.0.0.1"), urlFor("10.0.1.1")], source), 2);
  book.admit(urlFor("10.0.0.1"), "node-a");
  assert.throws(
    () => book.admit(urlFor("10.0.1.1"), "node-b"),
    { code: "P2P_SOURCE_ACTIVE_LIMIT" },
  );
  assert.equal(book.activeUrls().length, 1);
});

test("one source flood cannot fill the outbound dial set in maintainPeers", async () => {
  const trusted = new Map();
  for (let i = 1; i <= 8; i += 1) {
    trusted.set(`flood-${i}`, { publicKey: "a".repeat(64), tlsFingerprint: "b".repeat(64), url: urlFor(`10.0.0.${i}`) });
  }
  trusted.set("other", { publicKey: "a".repeat(64), tlsFingerprint: "b".repeat(64), url: urlFor("10.0.1.1") });
  const peerBook = new PeerBook({
    trusted,
    maxActivePerSource: 2,
    maxCandidatesPerSource: 8,
    maxCandidatesPerSubnet: 8,
  });
  const attempted = [];
  const node = {
    dialing: false,
    closing: false,
    closed: false,
    trustedNodes: trusted,
    peerBook,
    connectPeer: async (url) => { attempted.push(url); },
    peers: new Set(),
    pins: new Set(),
    tlsIdentity: null,
    peerSourceLimits: normalizePeerSourceLimits({ maxOutboundTargetsPerSource: 2 }),
  };
  await ChainNode.prototype.maintainPeers.call(node);
  const floodSource = peerSourceKeyForUrl(urlFor("10.0.0.1"));
  const otherSource = peerSourceKeyForUrl(urlFor("10.0.1.1"));
  assert.equal(attempted.filter((url) => peerSourceKeyForUrl(url) === floodSource).length, 2);
  assert.ok(attempted.some((url) => peerSourceKeyForUrl(url) === otherSource), "a diverse source is still dialled");
  assert.equal(attempted.length, 3);
});

test("ChainNode rejects invalid source diversity config before touching storage", () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-source-config-node-"));
  try {
    assert.throws(() => new ChainNode({
      dataDir: join(dir, "data"),
      genesis: { chainId: "snn-source-config-test", validators: [] },
      peerSourceLimits: { maxInboundPeersPerSource: 0 },
    }), { code: "P2P_SOURCE_CONFIG_INVALID" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("node CLI rejects invalid source diversity config before reading Genesis", () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-source-config-cli-"));
  try {
    const config = join(dir, "source.json");
    writeFileSync(config, JSON.stringify({ maxOutboundTargetsPerSource: 0 }));
    const result = spawnSync(process.execPath, [
      CLI, "--mode", "relay", "--port", "8001", "--data", "./unused",
      "--genesis", "./missing-genesis.json", "--p2p-source-config", config,
    ], { encoding: "utf8", timeout: 5000 });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /invalid P2P source diversity config/);
    assert.doesNotMatch(result.stderr, /cannot read Genesis file/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
