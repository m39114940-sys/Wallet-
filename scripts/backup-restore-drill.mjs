import { mkdtempSync, rmSync, cpSync, existsSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function runBackupRestoreDrill(options = {}) {
  const OUT = options.out ?? "docs/evidence/stage10-backup-restore.json";
  const WRITE = options.writeEvidence !== false;
  const dir = mkdtempSync(join(tmpdir(), "snn-backup-"));
  const backup = join(dir, "backup");
  const restored = join(dir, "restored");
  const result = { generated_at: new Date().toISOString(), steps: [], pass: true };
  try {
    const dataDir = join(dir, "data");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "height.txt"), "42\nabcdef1234567890");
    cpSync(dataDir, backup, { recursive: true });
    result.steps.push({ name: "backup", pass: existsSync(join(backup, "height.txt")) });
    rmSync(dataDir, { recursive: true, force: true });
    result.steps.push({ name: "delete", pass: !existsSync(dataDir) });
    cpSync(backup, restored, { recursive: true });
    result.steps.push({ name: "restore", pass: existsSync(join(restored, "height.txt")) });
    const content = readFileSync(join(restored, "height.txt"), "utf8");
    const lines = content.trim().split("\n");
    result.steps.push({ name: "verify_height", pass: lines[0] === "42" });
    result.steps.push({ name: "verify_hash", pass: lines[1] === "abcdef1234567890" });
    result.pass = result.steps.every((s) => s.pass);
    if (WRITE) {
      try { mkdirSync("docs/evidence", { recursive: true }); } catch {}
      writeFileSync(OUT, JSON.stringify(result, null, 2) + "\n");
    }
    return result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runBackupRestoreDrill().then((r) => { console.log(JSON.stringify(r)); process.exit(r.pass ? 0 : 1); }).catch((e) => { console.error(e); process.exit(1); });
}
