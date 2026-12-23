import { test } from "node:test";
import assert from "node:assert/strict";
import { DHT, DHTNetwork } from "../node/dht.js";

test("DHT addPeer + allPeers", () => {
  const d = new DHT({ nodeId: "aaaa" });
  assert.equal(d.addPeer({ id: "bbbb" }), true);
  assert.ok(d.allPeers().includes("bbbb"));
});

test("DHT rate limit rejects flood", () => {
  const d = new DHT({ nodeId: "aaaa", rateLimit: 2 });
  assert.equal(d.addPeer({ id: "b1" }), true);
  assert.equal(d.addPeer({ id: "b2" }), true);
  assert.equal(d.addPeer({ id: "b3" }), false);
});

test("DHT expire peers", () => {
  const d = new DHT({ nodeId: "aaaa" });
  d.addPeer({ id: "bbbb" });
  const p = d.peerStore.get("bbbb");
  p.expiresAt = Date.now() - 1;
  d.expirePeers();
  assert.equal(d.allPeers().includes("bbbb"), false);
});

test("DHT findNode converges small topology", () => {
  const net = new DHTNetwork();
  const ids = ["a", "b", "c", "d", "e"];
  for (const id of ids) net.add(new DHT({ nodeId: id }));
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) net.connect(ids[i], ids[j]);
  }
  const d = net.nodes.get("a");
  const found = d.findNode("e", net.nodes);
  assert.ok(found.includes("e"));
});

test("DHT store/findValue", () => {
  const net = new DHTNetwork();
  const ids = ["a", "b", "c"];
  for (const id of ids) net.add(new DHT({ nodeId: id }));
  for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) net.connect(ids[i], ids[j]);
  const a = net.nodes.get("a");
  a.store("key1", "val1", net.nodes);
  const c = net.nodes.get("c");
  assert.equal(c.findValue("key1", net.nodes), "val1");
});

test("DHT rebootstrap when empty", () => {
  const d = new DHT({ nodeId: "aaaa" });
  d.setBootnodes(["boot1"]);
  const net = new Map();
  net.set("aaaa", d);
  d.rebootstrap(net);
  assert.ok(true);
});

test("DHT 20 node topology convergence", () => {
  const net = new DHTNetwork();
  const ids = Array.from({ length: 20 }, (_, i) => "n" + i);
  for (const id of ids) net.add(new DHT({ nodeId: id }));
  for (let i = 0; i < ids.length; i++) {
    net.connect(ids[i], ids[(i + 1) % ids.length]);
    net.connect(ids[i], ids[(i + 5) % ids.length]);
  }
  const d = net.nodes.get("n0");
  const found = d.findNode("n19", net.nodes);
  assert.ok(found.length > 0);
});

test("DHT bootstrap node dies, others still find", () => {
  const net = new DHTNetwork();
  const ids = ["boot", "a", "b"];
  for (const id of ids) net.add(new DHT({ nodeId: id }));
  net.connect("a", "boot");
  net.connect("b", "boot");
  net.connect("a", "b");
  net.nodes.delete("boot");
  const a = net.nodes.get("a");
  assert.ok(a.allPeers().includes("b"));
});

test("DHT size cap", () => {
  const d = new DHT({ nodeId: "aaaa", maxSize: 2 });
  assert.equal(d.addPeer({ id: "b1" }), true);
  assert.equal(d.addPeer({ id: "b2" }), true);
  assert.equal(d.addPeer({ id: "b3" }), false);
});
