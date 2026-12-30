// Repeatable attack generator for stress/DDoS testing (software only).
import crypto from "node:crypto";
import { StressGuard } from "./stress-guard.js";

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s |= 0; s = (s + 0x6D2B79F5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class AttackSimulator {
  constructor({ seed = 1, guardOptions = {} } = {}) {
    this.seed = seed;
    this.rng = rng(seed);
    this.guard = new StressGuard(guardOptions);
  }
  runScenario(name, fn) {
    const before = this.guard.stats();
    const r = fn(this.guard, this.rng);
    const after = this.guard.stats();
    return { scenario: name, ...r, guardDelta: { accepted: after.accepted - before.accepted, rejected: after.rejected - before.rejected, dropped: after.dropped - before.dropped } };
  }
  invalidFlood(n = 1000) {
    return this.runScenario("invalid-flood", (g) => {
      let rejected = 0;
      for (let i = 0; i < n; i++) {
        const res = g.allowMessage("attacker", 10, `m-${i}`);
        if (!res.ok) rejected++;
      }
      return { sent: n, rejected };
    });
  }
  connectionFlood(n = 200, ip = "10.0.0.1") {
    return this.runScenario("connection-flood", (g) => {
      let accepted = 0, rejected = 0;
      for (let i = 0; i < n; i++) {
        const res = g.allowConnection(ip);
        if (res.ok) accepted++; else rejected++;
      }
      return { sent: n, accepted, rejected };
    });
  }
  largeMessage(n = 100) {
    return this.runScenario("large-message", (g) => {
      let rejected = 0;
      for (let i = 0; i < n; i++) {
        const res = g.allowMessage("attacker", 1024 * 1024, `big-${i}`);
        if (!res.ok) rejected++;
      }
      return { sent: n, rejected };
    });
  }
  unlimitedPeer(n = 2000) {
    return this.runScenario("unlimited-peer", (g) => {
      let accepted = 0, rejected = 0;
      for (let i = 0; i < n; i++) {
        const res = g.allowMessage("peer-x", 10, `u-${i}`);
        if (res.ok) accepted++; else rejected++;
      }
      return { sent: n, accepted, rejected };
    });
  }
  churn(n = 50) {
    return this.runScenario("churn", (g) => {
      let accepted = 0, rejected = 0;
      for (let i = 0; i < n; i++) {
        const c = g.allowConnection("10.0.0.2");
        if (c.ok) accepted++; else rejected++;
        g.releaseConnection("10.0.0.2");
      }
      return { cycles: n, accepted, rejected };
    });
  }
  eclipse(n = 40) {
    return this.runScenario("eclipse", (g) => {
      let accepted = 0, rejected = 0;
      for (let i = 0; i < n; i++) {
        const res = g.allowConnection("10.0.0.3");
        if (res.ok) accepted++; else rejected++;
      }
      return { sent: n, accepted, rejected };
    });
  }
  replay(n = 100) {
    return this.runScenario("replay", (g) => {
      let accepted = 0, rejected = 0;
      for (let i = 0; i < n; i++) {
        const res = g.allowMessage("peer-y", 10, "same-id");
        if (res.ok) accepted++; else rejected++;
      }
      return { sent: n, accepted, rejected };
    });
  }
  runAll() {
    return {
      seed: this.seed,
      scenarios: [
        this.invalidFlood(),
        this.connectionFlood(),
        this.largeMessage(),
        this.unlimitedPeer(),
        this.churn(),
        this.eclipse(),
        this.replay(),
      ],
      finalStats: this.guard.stats(),
    };
  }
}