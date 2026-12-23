// Recovery helpers for chain storage. Fail-closed on corrupt JSON without backup.

import { existsSync, readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { RecordLog } from "../js/record-log.js";

const CHAIN_STORAGE_CORRUPT = "CHAIN_STORAGE_CORRUPT";

function makeError() {
  const err = new Error("تخزين السلسلة تالف ولا يوجد نسخة احتياطية صالحة.");
  err.code = CHAIN_STORAGE_CORRUPT;
  return err;
}

function isValidChainJson(text) {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" && Array.isArray(parsed.blocks);
  } catch {
    return false;
  }
}

export function recoverChainStorage(dataDir, { storageLock, log = () => {} } = {}) {
  const dir = (storageLock && storageLock.dataDirectory) ? storageLock.dataDirectory : dataDir;
  const chainPath = join(dir, "chain.json");
  const bakPath = join(dir, "chain.json.bak");

  // JSON storage recovery.
  if (existsSync(chainPath)) {
    let corrupt = false;
    let text = "";
    try {
      text = readFileSync(chainPath, "utf8");
      if (text.trim().length === 0) corrupt = true;
      else if (!isValidChainJson(text)) corrupt = true;
    } catch {
      corrupt = true;
    }
    if (corrupt) {
      if (existsSync(bakPath)) {
        let bakText = "";
        try { bakText = readFileSync(bakPath, "utf8"); } catch { bakText = ""; }
        if (isValidChainJson(bakText)) {
          writeFileSync(chainPath, bakText, "utf8");
          log("chain storage recovered from chain.json.bak");
          return { recovered: true, mode: "json" };
        }
      }
      throw makeError();
    }
  }

  // Log storage recovery: truncate a torn final line in the last segment.
  const logDir = join(dir, "blocks-log");
  if (existsSync(logDir)) {
    try {
      const st = statSync(logDir);
      if (st.isDirectory()) {
        const files = readdirSync(logDir).filter((n) => /^seg-\d{6}\.log$/.test(n)).sort();
        if (files.length > 0) {
          const last = join(logDir, files[files.length - 1]);
          const buf = readFileSync(last);
          if (buf.length > 0 && buf[buf.length - 1] !== 0x0a) {
            const committed = buf.lastIndexOf(0x0a) + 1;
            writeFileSync(last, buf.subarray(0, committed));
            log("truncated torn final line in block log");
          }
        }
      }
    } catch {
      // Fall through; RecordLog verification will surface real corruption.
    }
    // Validate by opening; RecordLog verifies all entries.
    try {
      const rl = new RecordLog(logDir);
      // touch length to ensure open
      void rl.length;
    } catch (err) {
      // If it's only a torn tail, already handled; otherwise rethrow.
      if (err && err.code === "LOG_CORRUPT") {
        // Try to detect torn tail already truncated; if still corrupt, fail.
        throw err;
      }
      throw err;
    }
  }

  return { recovered: false, mode: "none" };
}
