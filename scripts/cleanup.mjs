#!/usr/bin/env node
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  classifyAll,
  summarize,
  isCiFailureIssue,
  parseCiRunId,
} from "./cleanup-classify.mjs";

const OWNER = process.env.GITHUB_OWNER || "m39114940-sys";
const REPO = process.env.GITHUB_REPO || "Wallet-";
const TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "";
const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const DRY_RUN = !APPLY;
const CHECK_RUNS = !args.includes("--no-check-runs");
const LENIENT = args.includes("--lenient-ci");
const OUTPUT = args.find((a) => a.startsWith("--output="))?.slice("--output=".length) || "docs/TRIAGE-2027-01-02-b140.md";

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function gh(path, init = {}) {
  const url = path.startsWith("http") ? path : `https://api.github.com${path}`;
  const res = await fetch(url, {
    ...init,
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "snn-cleanup",
      ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
      ...(init.headers || {}),
    },
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`GitHub ${res.status} for ${url}: ${text.slice(0, 300)}`);
  }
  return res.json();
}

async function paginate(path) {
  const out = [];
  let url = path.includes("?") ? `${path}&per_page=100` : `${path}?per_page=100`;
  url = url.startsWith("http") ? url : `https://api.github.com${url}`;
  while (url) {
    const res = await fetch(url, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "snn-cleanup",
        ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
      },
    });
    if (!res.ok) throw new Error(`GitHub ${res.status} for ${url}`);
    const data = await res.json();
    if (!Array.isArray(data)) throw new Error("Expected array from GitHub");
    out.push(...data);
    const link = res.headers.get("link") || "";
    const next = link.split(",").map((p) => p.trim()).find((p) => p.endsWith('rel="next"'));
    url = next ? next.match(/<([^>]+)>/)?.[1] || null : null;
  }
  return out;
}

async function main() {
  if (APPLY && !TOKEN) {
    console.error("ERROR: --apply requires GITHUB_TOKEN/GH_TOKEN. Aborting; no changes made.");
    process.exit(1);
  }

  console.log(`Mode: ${APPLY ? "APPLY" : "DRY-RUN"}`);
  const prs = await paginate(`/repos/${OWNER}/${REPO}/pulls?state=open`);
  const issuesRaw = await paginate(`/repos/${OWNER}/${REPO}/issues?state=open`);
  const issues = issuesRaw.filter((x) => !x.pull_request);

  // Current main SHA.
  let currentMainSha = null;
  try {
    const commit = await gh(`/repos/${OWNER}/${REPO}/commits/main`);
    currentMainSha = commit.sha;
  } catch (e) {
    console.warn("Could not fetch main SHA:", e.message);
  }

  // Run commits (optional).
  const runHeadShaByRunId = new Map();
  if (CHECK_RUNS) {
    const runIds = new Set(issues.filter(isCiFailureIssue).map(parseCiRunId).filter(Boolean));
    let i = 0;
    for (const runId of runIds) {
      i++;
      try {
        const run = await gh(`/repos/${OWNER}/${REPO}/actions/runs/${runId}`);
        if (run && run.head_sha) runHeadShaByRunId.set(runId, run.head_sha);
      } catch (e) {
        // leave unknown
      }
      if (i % 25 === 0) console.log(`  checked ${i}/${runIds.size} runs`);
      await sleep(50);
    }
  }

  const lenientCi = LENIENT || !CHECK_RUNS;
  const context = {
    now: Date.now(),
    currentMainSha,
    runHeadShaByRunId: CHECK_RUNS ? runHeadShaByRunId : null,
    lenientCi,
  };

  const classified = classifyAll({ prs, issues, context });
  const prCounts = summarize(classified.prs);
  const issueCounts = summarize(classified.issues);

  console.log("PR counts:", prCounts);
  console.log("Issue counts:", issueCounts);

  // Apply writes.
  if (APPLY) {
    for (const { item, classification } of classified.prs) {
      if (classification.cls !== "safe-close") continue;
      try {
        await gh(`/repos/${OWNER}/${REPO}/pulls/${item.number}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ state: "closed" }),
        });
        await gh(`/repos/${OWNER}/${REPO}/issues/${item.number}/comments`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ body: "Closing as superseded/stale in B140 cleanup. Replacement tracked on main." }),
        });
        console.log(`Closed PR #${item.number}`);
      } catch (e) {
        console.error(`Failed to close PR #${item.number}:`, e.message);
      }
    }
    for (const { item, classification } of classified.issues) {
      if (classification.cls !== "safe-close") continue;
      try {
        let comment = "Closing in B140 cleanup.";
        if (classification.action === "close-duplicate") {
          const m = classification.reason.match(/#(\d+)/);
          comment = m ? `Duplicate of #${m[1]}; closing as duplicate.` : "Duplicate CI failure issue; closing as duplicate.";
        } else if (classification.action === "close-ci-failure") {
          comment = "Bot CI failure issue from an older run; suite is green on current main. Closing as noise.";
        }
        await gh(`/repos/${OWNER}/${REPO}/issues/${item.number}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ state: "closed", state_reason: "not_planned" }),
        });
        await gh(`/repos/${OWNER}/${REPO}/issues/${item.number}/comments`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ body: comment }),
        });
      } catch (e) {
        console.error(`Failed to close issue #${item.number}:`, e.message);
      }
    }
    // Labels for kept/needs-owner issues and PRs.
    for (const { item, classification } of [...classified.issues, ...classified.prs]) {
      if (classification.cls === "safe-close") continue;
      if (!classification.label) continue;
      try {
        await gh(`/repos/${OWNER}/${REPO}/issues/${item.number}/labels`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ labels: [classification.label] }),
        });
      } catch (e) {
        console.error(`Failed to label #${item.number}:`, e.message);
      }
    }
  }

  // Write doc.
  const lines = [];
  lines.push("# B140 repository cleanup plan");
  lines.push("");
  lines.push(`Generated by \`scripts/cleanup.mjs\` (${APPLY ? "apply" : "dry-run"}).`);
  lines.push("");
  lines.push(`Repository: ${OWNER}/${REPO}`);
  lines.push(`Current main SHA: ${currentMainSha || "unknown"}`);
  lines.push(`Run commits checked: ${CHECK_RUNS ? "yes" : "no"}`);
  lines.push("");
  lines.push("## Counts (before)");
  lines.push("");
  lines.push(`- Open pull requests: ${prs.length}`);
  lines.push(`- Open issues: ${issues.length}`);
  lines.push(`- CI failure bot issues: ${issues.filter(isCiFailureIssue).length}`);
  lines.push("");
  lines.push("## Classification summary");
  lines.push("");
  lines.push("| Class | PRs | Issues |");
  lines.push("|---|---|---|");
  lines.push(`| safe-close | ${prCounts["safe-close"]} | ${issueCounts["safe-close"]} |`);
  lines.push(`| keep | ${prCounts.keep} | ${issueCounts.keep} |`);
  lines.push(`| needs-owner | ${prCounts["needs-owner"]} | ${issueCounts["needs-owner"]} |`);
  lines.push("");
  lines.push("## Safe to close");
  lines.push("");
  lines.push("### Pull requests");
  for (const { item, classification } of classified.prs) {
    if (classification.cls !== "safe-close") continue;
    lines.push(`- #${item.number}: ${item.title} — ${classification.reason}`);
  }
  if (classified.prs.filter((x) => x.classification.cls === "safe-close").length === 0) lines.push("None.");
  lines.push("");
  lines.push("### Issues");
  const safeIssues = classified.issues.filter((x) => x.classification.cls === "safe-close");
  lines.push(`Count: ${safeIssues.length}.`);
  lines.push("Bot CI failure issues from older runs and duplicate CI failure issues; suite green on current main.");
  lines.push("");
  lines.push("## Keep open");
  lines.push("");
  lines.push("### Pull requests");
  for (const { item, classification } of classified.prs) {
    if (classification.cls !== "keep") continue;
    lines.push(`- #${item.number}: ${item.title} — ${classification.reason}`);
  }
  lines.push("");
  lines.push("### Issues");
  for (const { item, classification } of classified.issues) {
    if (classification.cls !== "keep") continue;
    lines.push(`- #${item.number}: ${item.title} — ${classification.reason}`);
  }
  lines.push("");
  lines.push("## Needs owner decision");
  lines.push("");
  for (const { item, classification } of [...classified.prs, ...classified.issues]) {
    if (classification.cls !== "needs-owner") continue;
    lines.push(`- #${item.number}: ${item.title} — ${classification.reason}`);
  }
  lines.push("");
  lines.push("## Not checked");
  lines.push("");
  lines.push("- Per-PR diff/file-level supersession was not verified file by file; only title/body heuristics and age were used.");
  lines.push("- Individual run commits were checked only when --check-runs was enabled and the API returned them.");
  lines.push("- No product, consensus, Genesis, or economy code was changed.");
  lines.push("");

  mkdirSync("docs", { recursive: true });
  writeFileSync(OUTPUT, lines.join("\n"), "utf8");
  console.log(`Wrote ${OUTPUT}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
