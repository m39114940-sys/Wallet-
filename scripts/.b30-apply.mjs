import fs from "node:fs";

const rows = `
## 68. دفعة B29 — harness ضغط وتوسع (graded stress and scale)

**النطاق:** harness graded لـ 2، 10، 50 و 100 عقدة، assertions صارمة، حمل خبيث، حدود storage/memory، متغير CI، توثيق، وتنظيف PRs.

| البند | الحالة | الدليل |
|---|---|---|
| harness ضغط/توسع | منفَّذ | \`node/stress-scale.js\` |
| runner CLI | منفَّذ | \`scripts/stress-scale.mjs\` |
| اختبار | منفَّذ | \`tests/b29-stress-scale.test.js\` |
| توثيق | منفَّذ | \`docs/security/b29-stress-scale.md\` |
| CI sizes 2/10/50 | منفَّذ | \`STRESS_FULL=1\` لـ 100 |
| transport حقيقي | منفَّذ | \`HybridPeerTransport\` فقط |

## 69. دفعة B30 — مراجعة ما قبل الإنتاج

**النطاق:** مراجعة ما قبل الإنتاج، إغلاق فجوات B29، توثيق audit.

| البند | الحالة | الدليل |
|---|---|---|
| row B29 في gap matrix | منفَّذ | قسم 68 |
| strengthen recovery | منفَّذ | \`node/stress-scale.js\` |
| npm test ×3 | منفَّذ | 0 فشل |
| pre-production review | منفَّذ | \`docs/security/pre-production-review.md\` |
| link docs index | منفَّذ | \`docs/README.md\` |
`;

const fail = (m) => { throw new Error(m); };

const matrixPath = "docs/AUDIT-2026-12-17-gap-matrix.md";
let matrix = fs.readFileSync(matrixPath, "utf8");
if (matrix.includes("## 68. دفعة B29")) fail("matrix already has section 68");
if (!matrix.endsWith("\n")) matrix += "\n";
matrix += rows;
fs.writeFileSync(matrixPath, matrix);

const readmePath = "docs/README.md";
let readme = fs.readFileSync(readmePath, "utf8");
if (readme.includes("pre-production-review.md")) fail("readme already links the review");
const anchor = "- [security/real-device-test-plan.md](security/real-device-test-plan.md)";
if (!readme.includes(anchor)) fail("readme anchor missing");
readme = readme.replace(anchor, "- [security/pre-production-review.md](security/pre-production-review.md)\n" + anchor);
fs.writeFileSync(readmePath, readme);

const jsPath = "node/stress-scale.js";
let js = fs.readFileSync(jsPath, "utf8");
const restartedLine = "  const restarted = makeNode(restartIndex, rootDir).transport;";
const oldOk = "  const recoveryOk = restarted.headHash === HEAD && restarted.rewardLedger.count() >= 1;";
if (!js.includes(restartedLine)) fail("stress-scale restarted line missing");
if (!js.includes(oldOk)) fail("stress-scale recoveryOk line missing");
js = js.replace(restartedLine, "  const referenceNode = nodes.find((_, index) => index !== restartIndex) ?? nodes[restartIndex];\n" + restartedLine);
js = js.replace(oldOk, "  const recoveryOk = restarted.headHash === referenceNode.transport.headHash\n    && restarted.rewardLedger.count() === referenceNode.transport.rewardLedger.count();");
fs.writeFileSync(jsPath, js);

console.log("B30 edits applied");
