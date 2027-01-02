import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyAll, summarize } from "../scripts/cleanup-classify.mjs";

test("classifies superseded PR as safe-close", () => {
  const prs = [{ number: 36, title: "Re-found Model F economy modules", body: "superseded by main", created_at: "2026-11-28T00:00:00Z", draft: true }];
  const r = classifyAll({ prs, issues: [], context: { lenientCi: true } });
  assert.equal(r.prs[0].classification.cls, "safe-close");
});

test("classifies license PR as needs-owner", () => {
  const prs = [{ number: 45, title: "Docs: state that no license is granted", body: "", created_at: "2026-11-30T00:00:00Z", draft: true }];
  const r = classifyAll({ prs, issues: [], context: { lenientCi: true } });
  assert.equal(r.prs[0].classification.cls, "needs-owner");
});

test("classifies CI failure duplicates and canonical", () => {
  const issues = [
    { number: 10, title: "CI failure 123", body: "", user: { login: "github-actions[bot]" }, labels: [] },
    { number: 11, title: "CI failure 123", body: "", user: { login: "github-actions[bot]" }, labels: [] },
    { number: 12, title: "CI failure 999", body: "", user: { login: "github-actions[bot]" }, labels: [] },
  ];
  const r = classifyAll({ prs: [], issues, context: { lenientCi: true } });
  const byNum = Object.fromEntries(r.issues.map((x) => [x.item.number, x.classification.cls]));
  assert.equal(byNum[10], "safe-close");
  assert.equal(byNum[11], "safe-close");
  assert.equal(byNum[12], "safe-close");
  const dup = r.issues.find((x) => x.item.number === 11).classification;
  assert.match(dup.reason, /Duplicate CI failure of #10/);
});

test("keeps protected/curated issues", () => {
  const issues = [
    { number: 63, title: "design: state commitment", body: "", user: { login: "owner" }, labels: [{ name: "security" }] },
    { number: 281, title: "Mining: external miner", body: "", user: { login: "owner" }, labels: [] },
  ];
  const r = classifyAll({ prs: [], issues, context: { lenientCi: true } });
  for (const x of r.issues) assert.equal(x.classification.cls, "keep");
});

test("summarize counts", () => {
  const prs = [{ number: 36, title: "x", body: "superseded", created_at: "2026-11-28T00:00:00Z", draft: true }];
  const issues = [{ number: 10, title: "CI failure 1", body: "", user: { login: "github-actions[bot]" }, labels: [] }];
  const r = classifyAll({ prs, issues, context: { lenientCi: true } });
  const pc = summarize(r.prs);
  const ic = summarize(r.issues);
  assert.equal(pc["safe-close"], 1);
  assert.equal(ic["safe-close"], 1);
});
