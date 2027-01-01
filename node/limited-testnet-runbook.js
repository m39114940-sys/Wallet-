// Limited testnet runbook, executable with one command (B125, 1.0.0-rc1).
//
// The release plan asks for one command that brings up a limited testnet, proves
// consensus, transactions, a restart and a partition heal, and leaves signed
// evidence behind. That is what this module and scripts/testnet-limited.mjs do.
//
// Safety rules enforced before anything starts:
//   - the chain id must not be a mainnet id (mainnet stays blocked by policy),
//   - validators must be between 4 and 7 (the dry-run contract),
//   - economics must stay off unless the caller explicitly opts in,
//   - the chain id and network name are required and bounded.
//
// The run itself reuses node/dryrun-testnet.js, which exercises real consensus,
// so the runbook cannot pass against a stub. It then checks every step of that
// report and only then writes evidence.
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { canonicalJson, sha256Hex } from "../chain/crypto.js";

export const RUNBOOK_VERSION = "snn-limited-testnet-runbook-v1";
export const RUNBOOK_MIN_VALIDATORS = 4;
export const RUNBOOK_MAX_VALIDATORS = 7;
export const RUNBOOK_MIN_ROUND_MS = 500;
export const FORBIDDEN_CHAIN_IDS = Object.freeze(["snn-mainnet", "mainnet", "snn-prod", "snn-production"]);

export class RunbookError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = "RunbookError";
    this.code = code;
    this.details = details;
  }
}

export function preflightLimitedTestnet(options = {}) {
  const errors = [];
  const chainId = options.chainId;
  const networkName = options.networkName;
  const validators = options.validators ?? RUNBOOK_MIN_VALIDATORS;
  const roundMs = options.roundMs ?? RUNBOOK_MIN_ROUND_MS;

  if (typeof chainId !== "string" || chainId.length === 0) {
    errors.push({ field: "chainId", code: "RUNBOOK_CHAIN_ID_REQUIRED", message: "chainId is required" });
  } else if (chainId.length > 64 || !/^[a-z0-9][a-z0-9-]*$/.test(chainId)) {
    errors.push({ field: "chainId", code: "RUNBOOK_CHAIN_ID_INVALID", message: "chainId must be lowercase letters, digits and dashes, at most 64 characters" });
  } else if (FORBIDDEN_CHAIN_IDS.includes(chainId)) {
    errors.push({ field: "chainId", code: "RUNBOOK_MAINNET_FORBIDDEN", message: `chainId ${chainId} is a mainnet id; the limited testnet runbook never runs against mainnet` });
  }
  if (typeof networkName !== "string" || networkName.length === 0 || networkName.length > 128) {
    errors.push({ field: "networkName", code: "RUNBOOK_NETWORK_NAME_INVALID", message: "networkName is required, at most 128 characters" });
  }
  if (!Number.isSafeInteger(validators) || validators < RUNBOOK_MIN_VALIDATORS || validators > RUNBOOK_MAX_VALIDATORS) {
    errors.push({ field: "validators", code: "RUNBOOK_VALIDATORS_INVALID", message: `validators must be an integer between ${RUNBOOK_MIN_VALIDATORS} and ${RUNBOOK_MAX_VALIDATORS}` });
  }
  if (!Number.isSafeInteger(roundMs) || roundMs < RUNBOOK_MIN_ROUND_MS) {
    errors.push({ field: "roundMs", code: "RUNBOOK_ROUND_MS_INVALID", message: `roundMs must be an integer of at least ${RUNBOOK_MIN_ROUND_MS}` });
  }
  if (options.economicsEnabled === true && options.allowEconomics !== true) {
    errors.push({ field: "economicsEnabled", code: "RUNBOOK_ECONOMICS_FORBIDDEN", message: "economics stay off in the limited testnet runbook; pass allowEconomics to override" });
  }
  return {
    ok: errors.length === 0,
    errors,
    plan: errors.length === 0 ? {
      runbookVersion: RUNBOOK_VERSION,
      chainId,
      networkName,
      validators,
      roundMs,
      economicsEnabled: options.economicsEnabled === true,
      steps: [
        "start validators and reach consensus",
        "submit a signed transfer",
        "restart one validator and rejoin",
        "heal a network partition",
        "verify finality and chain state",
        "write evidence",
      ],
    } : null,
  };
}

export function summarizeRunbookReport(report) {
  const steps = Array.isArray(report?.steps) ? report.steps : [];
  const failedSteps = steps.filter((step) => step?.ok !== true);
  const ok = report?.ok === true && steps.length > 0 && failedSteps.length === 0;
  return {
    ok,
    stepCount: steps.length,
    failedSteps: failedSteps.map((step) => step?.name ?? "unnamed"),
    chainId: report?.chainId ?? null,
    reportHash: report?.reportHash ?? null,
    startedAt: report?.startedAt ?? null,
    finishedAt: report?.finishedAt ?? null,
  };
}

function evidenceName(chainId, finishedAt) {
  const stamp = new Date(finishedAt).toISOString().replace(/[-:.]/g, "");
  return `limited-testnet-${chainId}-${stamp}`;
}

// Run the limited testnet and write evidence. `run` is injectable for tests; the
// default is the real in-process dry-run (4-7 validators, real consensus).
export async function runLimitedTestnet(options = {}) {
  const preflight = preflightLimitedTestnet(options);
  if (!preflight.ok) {
    throw new RunbookError("RUNBOOK_PREFLIGHT_FAILED", "limited testnet preflight failed", preflight.errors);
  }
  const log = typeof options.log === "function" ? options.log : () => {};
  const outDir = resolve(options.outDir ?? process.cwd());
  const evidenceDir = resolve(options.evidenceDir ?? join(outDir, "evidence"));
  const run = typeof options.run === "function"
    ? options.run
    : async (runOptions) => {
      const mod = await import("./dryrun-testnet.js");
      return mod.runTestnetDryRun(runOptions);
    };

  log(`runbook ${RUNBOOK_VERSION}: chainId=${preflight.plan.chainId} validators=${preflight.plan.validators}`);
  let report;
  try {
    report = await run({
      chainId: preflight.plan.chainId,
      nodes: preflight.plan.validators,
      validatorCount: preflight.plan.validators,
      roundMs: preflight.plan.roundMs,
      fast: options.fast !== false,
      outDir,
      keepArtifacts: options.keepArtifacts === true,
      log,
    });
  } catch (err) {
    throw new RunbookError("RUNBOOK_RUN_FAILED", `limited testnet run failed: ${err?.message ?? String(err)}`);
  }

  const summary = summarizeRunbookReport(report);
  const finishedAt = Number.isFinite(summary.finishedAt) ? summary.finishedAt : Date.now();
  // Hash only fixed-shape fields of the report. Free-text error messages stay in
  // the report body and do not go into the digest.
  const evidenceBasis = {
    runbookVersion: RUNBOOK_VERSION,
    plan: preflight.plan,
    chainId: summary.chainId,
    ok: summary.ok,
    stepCount: summary.stepCount,
    failedSteps: summary.failedSteps,
    reportHash: summary.reportHash,
    startedAt: summary.startedAt,
    finishedAt: summary.finishedAt,
  };
  const body = {
    runbookVersion: RUNBOOK_VERSION,
    plan: preflight.plan,
    summary,
    evidenceHash: sha256Hex(canonicalJson(evidenceBasis)),
    report,
  };
  mkdirSync(evidenceDir, { recursive: true });
  const base = evidenceName(preflight.plan.chainId, finishedAt);
  const jsonPath = join(evidenceDir, `${base}.json`);
  const markdownPath = join(evidenceDir, `${base}.md`);
  writeFileSync(jsonPath, JSON.stringify(body, null, 2));
  const lines = [
    `# Limited testnet evidence`,
    "",
    `- runbook: ${RUNBOOK_VERSION}`,
    `- chain id: ${preflight.plan.chainId}`,
    `- network: ${preflight.plan.networkName}`,
    `- validators: ${preflight.plan.validators}`,
    `- result: ${summary.ok ? "PASS" : "FAIL"}`,
    `- steps: ${summary.stepCount}`,
    `- failed steps: ${summary.failedSteps.length === 0 ? "none" : summary.failedSteps.join(", ")}`,
    `- report hash: ${summary.reportHash ?? "none"}`,
    `- evidence hash: ${body.evidenceHash}`,
    "",
    `Generated by scripts/testnet-limited.mjs.`,
  ];
  writeFileSync(markdownPath, `${lines.join("\n")}\n`);
  log(`evidence written: ${jsonPath}`);

  if (!summary.ok) {
    throw new RunbookError("RUNBOOK_STEPS_FAILED", "limited testnet did not pass every step", {
      failedSteps: summary.failedSteps,
      evidence: jsonPath,
    });
  }
  return {
    ...summary,
    steps: (Array.isArray(report.steps) ? report.steps : []).map((step) => ({ name: step?.name ?? "unnamed", ok: step?.ok === true })),
    evidence: jsonPath,
    markdown: markdownPath,
    evidenceHash: body.evidenceHash,
  };
}

export default {
  RUNBOOK_VERSION,
  RunbookError,
  preflightLimitedTestnet,
  summarizeRunbookReport,
  runLimitedTestnet,
};
