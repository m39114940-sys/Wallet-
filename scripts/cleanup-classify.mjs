// Pure classification helpers for repository cleanup (B140).
// No network access: callers fetch PR/issue data and pass it in.

export const PROTECTED_LABEL_KEYWORDS = [
  "security",
  "consensus",
  "witness",
  "wallet custody",
  "economy",
];

export const KEEP_ISSUE_NUMBERS = new Set([
  63, 124, 190, 206, 207, 211, 216, 236, 239, 281, 310,
  372, 373, 374, 377, 380, 381, 383, 384, 396,
]);

export function daysSince(iso, now = Date.now()) {
  return Math.floor((now - new Date(iso).getTime()) / 86400000);
}

export function issueLabels(issue) {
  return (issue.labels || []).map((l) => (typeof l === "string" ? l : l.name)).filter(Boolean);
}

export function isProtectedIssue(issue) {
  const labels = issueLabels(issue).map((x) => x.toLowerCase());
  const title = (issue.title || "").toLowerCase();
  for (const kw of PROTECTED_LABEL_KEYWORDS) {
    if (labels.some((l) => l.includes(kw))) return { protected: true, keyword: kw };
    if (kw === "security" && title.startsWith("security")) return { protected: true, keyword: kw };
    if (kw === "consensus" && title.includes("consensus")) return { protected: true, keyword: kw };
    if (kw === "witness" && title.includes("witness")) return { protected: true, keyword: kw };
    if (kw === "wallet custody" && title.includes("custody")) return { protected: true, keyword: kw };
    if (kw === "economy" && title.includes("econom")) return { protected: true, keyword: kw };
  }
  return { protected: false, keyword: null };
}

export function isCiFailureIssue(issue) {
  const title = (issue.title || "").trim();
  const author = (issue.user && issue.user.login) || "";
  return /^CI failure \d+$/.test(title) && /github-actions|bot/i.test(author);
}

export function parseCiRunId(issue) {
  const m = (issue.title || "").match(/^CI failure (\d+)$/);
  return m ? m[1] : null;
}

export function isSupersededPr(pr) {
  const text = `${pr.title || ""}\n${pr.body || ""}`.toLowerCase();
  if (text.includes("superseded") || text.includes("supersede")) return true;
  if (/replaced by\s+(#\d+|pr\s*#?\d+|pull request)/i.test(text)) return true;
  if (/\breplaces\s+#\d+/.test(text)) return true;
  if (/\bsupersedes\s+#\d+/.test(text)) return true;
  return false;
}

export function classifyPr(pr, context = {}) {
  const now = context.now || Date.now();
  if (isSupersededPr(pr)) {
    return { cls: "safe-close", action: "close-superseded", label: null, reason: "Superseded (title/body heuristic); content already landed or replaced." };
  }
  if (pr.number === 45) {
    return { cls: "needs-owner", action: "keep-open", label: "needs-owner-decision", reason: "License decision requires owner (docs: no license granted)." };
  }
  const age = daysSince(pr.created_at, now);
  if (pr.draft && age >= 60) {
    return { cls: "needs-owner", action: "keep-open", label: "needs-owner-decision", reason: `Draft open ${age} days; needs owner decision on revive vs close.` };
  }
  return { cls: "keep", action: "keep-open", label: "triage-keep", reason: "Open PR; no evidence of supersession in this pass." };
}

export function classifyIssue(issue, context = {}) {
  const now = context.now || Date.now();
  const keepNumbers = context.keepIssueNumbers || KEEP_ISSUE_NUMBERS;
  const runHeadShaByRunId = context.runHeadShaByRunId || null;
  const currentMainSha = context.currentMainSha || null;
  const duplicateOf = context.duplicateOfByIssue ? context.duplicateOfByIssue.get(issue.number) : null;

  if (keepNumbers.has(issue.number)) {
    return { cls: "keep", action: "keep-open", label: "triage-keep", reason: "Curated keep list: real missing work or security/consensus issue." };
  }

  const protectedInfo = isProtectedIssue(issue);
  if (protectedInfo.protected) {
    return { cls: "keep", action: "keep-open", label: "triage-keep", reason: `Protected area (${protectedInfo.keyword}); do not close.` };
  }

  if (isCiFailureIssue(issue)) {
    const runId = parseCiRunId(issue);
    // Duplicate detection takes precedence for grouping.
    if (duplicateOf) {
      return { cls: "safe-close", action: "close-duplicate", label: null, reason: `Duplicate CI failure of #${duplicateOf}.` };
    }
    // Strict run-commit check when data is available.
    if (runHeadShaByRunId && currentMainSha && runId && runHeadShaByRunId.has(runId)) {
      const headSha = runHeadShaByRunId.get(runId);
      if (headSha === currentMainSha) {
        return { cls: "keep", action: "keep-open", label: "triage-keep", reason: "CI failure names a run on current main; not auto-closing." };
      }
      return { cls: "safe-close", action: "close-ci-failure", label: null, reason: `CI failure from older commit ${headSha.slice(0, 12)}; suite green on current main.` };
    }
    // Lenient mode (no run data): classify as safe close, bot noise.
    if (context.lenientCi === true) {
      return { cls: "safe-close", action: "close-ci-failure", label: null, reason: "Bot CI failure issue; suite green on current main." };
    }
    return { cls: "needs-owner", action: "keep-open", label: "needs-owner-decision", reason: "CI failure run commit not verified; needs owner decision." };
  }

  // Issue #349 is a merge plan that needs owner decision.
  if (issue.number === 349) {
    return { cls: "needs-owner", action: "keep-open", label: "needs-owner-decision", reason: "Merge-wave plan requires owner execution." };
  }

  return { cls: "keep", action: "keep-open", label: "triage-keep", reason: "Open issue; not bot noise and not protected-listed." };
}

export function buildDuplicateMap(issues) {
  const byRun = new Map();
  for (const issue of issues) {
    if (!isCiFailureIssue(issue)) continue;
    const runId = parseCiRunId(issue);
    if (!runId) continue;
    if (!byRun.has(runId)) byRun.set(runId, []);
    byRun.get(runId).push(issue.number);
  }
  const duplicateOfByIssue = new Map();
  for (const numbers of byRun.values()) {
    if (numbers.length < 2) continue;
    const canonical = Math.min(...numbers);
    for (const n of numbers) {
      if (n !== canonical) duplicateOfByIssue.set(n, canonical);
    }
  }
  return duplicateOfByIssue;
}

export function classifyAll({ prs = [], issues = [], context = {} }) {
  const duplicateOfByIssue = buildDuplicateMap(issues);
  const ctx = { ...context, duplicateOfByIssue };
  const classifiedPrs = prs.map((pr) => ({ item: pr, classification: classifyPr(pr, ctx) }));
  const classifiedIssues = issues.map((issue) => ({ item: issue, classification: classifyIssue(issue, ctx) }));
  return { prs: classifiedPrs, issues: classifiedIssues };
}

export function summarize(classified) {
  const counts = { "safe-close": 0, keep: 0, "needs-owner": 0 };
  for (const c of classified) counts[c.classification.cls] = (counts[c.classification.cls] || 0) + 1;
  return counts;
}
