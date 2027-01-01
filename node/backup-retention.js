// Durable backup and retention (B125, 1.0.0-rc1).
//
// Chain data, signer journals and evidence directories must survive a disk loss.
// A backup here is an immutable directory with a manifest that lists every file,
// its size and its SHA-256. Retention keeps a bounded number of backups and a
// bounded age, so a node cannot fill its disk with copies.
//
// Values are owner-tunable, documented in docs/operations/backup-retention.md:
//   keepCount  5      how many backups stay on disk
//   maxAgeMs   7 days how long a backup may stay
// Both can be overridden per call or per command line flag.
import {
  createHash,
} from "node:crypto";
import {
  copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export const DEFAULT_BACKUP_KEEP_COUNT = 5;
export const DEFAULT_BACKUP_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const BACKUP_MANIFEST_NAME = "manifest.json";
export const BACKUP_SCHEMA = "snn-backup-v1";

export class BackupError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "BackupError";
    this.code = code;
  }
}

function positiveInt(value, fallback, label) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new BackupError("BACKUP_INVALID_CONFIG", `${label} must be a positive integer`);
  }
  return value;
}

function normalizeFiles(files) {
  if (!Array.isArray(files) || files.length === 0) {
    throw new BackupError("BACKUP_INVALID_CONFIG", "at least one source file is required");
  }
  const seen = new Set();
  return files.map((entry) => {
    const path = typeof entry === "string" ? entry : entry?.path;
    if (typeof path !== "string" || path.length === 0) {
      throw new BackupError("BACKUP_INVALID_CONFIG", "every source file needs a path");
    }
    const absolute = resolve(path);
    if (!existsSync(absolute) || !statSync(absolute).isFile()) {
      throw new BackupError("BACKUP_SOURCE_MISSING", `source file not found: ${path}`);
    }
    const name = typeof entry?.name === "string" && entry.name.length > 0 ? entry.name : basename(absolute);
    if (name.includes("/") || name.includes("\\") || name === BACKUP_MANIFEST_NAME) {
      throw new BackupError("BACKUP_INVALID_CONFIG", `backup file name is not allowed: ${name}`);
    }
    if (seen.has(name)) throw new BackupError("BACKUP_INVALID_CONFIG", `duplicate backup file name: ${name}`);
    seen.add(name);
    return { path: absolute, name };
  });
}

export function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function backupIdFrom(now) {
  const iso = new Date(now).toISOString().replace(/[-:.]/g, "");
  return `backup-${iso}`;
}

function uniqueBackupDir(backupDir, id) {
  let candidate = join(backupDir, id);
  let index = 1;
  while (existsSync(candidate)) {
    candidate = join(backupDir, `${id}-${index}`);
    index += 1;
  }
  return candidate;
}

export function readManifest(backupPath) {
  const manifestPath = join(backupPath, BACKUP_MANIFEST_NAME);
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (err) {
    throw new BackupError("BACKUP_MANIFEST_INVALID", `cannot read manifest at ${backupPath}: ${err?.message ?? String(err)}`);
  }
  if (!parsed || parsed.schema !== BACKUP_SCHEMA || !Array.isArray(parsed.files)) {
    throw new BackupError("BACKUP_MANIFEST_INVALID", `manifest at ${backupPath} is not a ${BACKUP_SCHEMA} manifest`);
  }
  for (const file of parsed.files) {
    if (typeof file?.name !== "string" || !/^[0-9a-f]{64}$/.test(String(file?.sha256 ?? "")) ||
        !Number.isSafeInteger(file?.size)) {
      throw new BackupError("BACKUP_MANIFEST_INVALID", `manifest at ${backupPath} has a malformed file entry`);
    }
  }
  if (typeof parsed.createdAt !== "number" || !Number.isFinite(parsed.createdAt)) {
    throw new BackupError("BACKUP_MANIFEST_INVALID", `manifest at ${backupPath} has no createdAt`);
  }
  return parsed;
}

export function listBackups(backupDir) {
  if (!existsSync(backupDir)) return [];
  const entries = readdirSync(backupDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("backup-"))
    .map((entry) => entry.name);
  const backups = [];
  for (const name of entries) {
    try {
      const manifest = readManifest(join(backupDir, name));
      backups.push({ id: name, path: join(backupDir, name), createdAt: manifest.createdAt, manifest });
    } catch {
      // A half-written directory is not a backup; retention will remove it as stale.
    }
  }
  backups.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
  return backups;
}

// Keep the newest `keepCount` backups and drop anything older than `maxAgeMs`.
// The newest backup is always kept, even when it is older than maxAgeMs, so a
// quiet chain never ends up with zero restore points.
export function pruneBackups(backupDir, options = {}) {
  const keepCount = positiveInt(options.keepCount, DEFAULT_BACKUP_KEEP_COUNT, "keepCount");
  const maxAgeMs = positiveInt(options.maxAgeMs, DEFAULT_BACKUP_MAX_AGE_MS, "maxAgeMs");
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const backups = listBackups(backupDir);
  const kept = [];
  const removed = [];
  backups.forEach((backup, index) => {
    const tooMany = index >= keepCount;
    const tooOld = now - backup.createdAt > maxAgeMs;
    if (index > 0 && (tooMany || tooOld)) {
      rmSync(backup.path, { recursive: true, force: true });
      removed.push(backup.id);
    } else {
      kept.push(backup.id);
    }
  });
  return { kept, removed, keepCount, maxAgeMs };
}

export function createBackup(options = {}) {
  const files = normalizeFiles(options.files);
  if (typeof options.backupDir !== "string" || options.backupDir.length === 0) {
    throw new BackupError("BACKUP_INVALID_CONFIG", "backupDir is required");
  }
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const backupDir = resolve(options.backupDir);
  mkdirSync(backupDir, { recursive: true });
  const id = backupIdFrom(now);
  const finalPath = uniqueBackupDir(backupDir, id);
  const stagingPath = `${finalPath}.tmp`;
  mkdirSync(stagingPath, { recursive: false });
  try {
    const manifestFiles = files.map((file) => {
      const target = join(stagingPath, file.name);
      copyFileSync(file.path, target);
      const stats = statSync(target);
      return { name: file.name, size: stats.size, sha256: sha256File(target), source: file.path };
    });
    const manifest = {
      schema: BACKUP_SCHEMA,
      id: basename(finalPath),
      label: typeof options.label === "string" ? options.label : null,
      createdAt: now,
      files: manifestFiles,
    };
    writeFileSync(join(stagingPath, BACKUP_MANIFEST_NAME), JSON.stringify(manifest, null, 2));
    renameSync(stagingPath, finalPath);
    const retention = pruneBackups(backupDir, {
      keepCount: options.keepCount,
      maxAgeMs: options.maxAgeMs,
      now,
    });
    return {
      ok: true,
      id: basename(finalPath),
      path: finalPath,
      createdAt: now,
      files: manifestFiles.map((file) => file.name),
      bytes: manifestFiles.reduce((total, file) => total + file.size, 0),
      retention,
    };
  } catch (err) {
    rmSync(stagingPath, { recursive: true, force: true });
    if (err instanceof BackupError) throw err;
    throw new BackupError("BACKUP_FAILED", `backup failed: ${err?.message ?? String(err)}`);
  }
}

export function verifyBackup(backupDir, id) {
  const path = join(resolve(backupDir), id);
  if (!existsSync(path)) throw new BackupError("BACKUP_NOT_FOUND", `backup not found: ${id}`);
  const manifest = readManifest(path);
  const mismatches = [];
  for (const file of manifest.files) {
    const filePath = join(path, file.name);
    if (!existsSync(filePath)) {
      mismatches.push({ name: file.name, reason: "missing" });
      continue;
    }
    const stats = statSync(filePath);
    if (stats.size !== file.size) {
      mismatches.push({ name: file.name, reason: "size" });
      continue;
    }
    if (sha256File(filePath) !== file.sha256) mismatches.push({ name: file.name, reason: "sha256" });
  }
  return { ok: mismatches.length === 0, id, path, manifest, mismatches };
}

export function restoreBackup(options = {}) {
  const { backupDir, id } = options;
  if (typeof backupDir !== "string" || typeof id !== "string") {
    throw new BackupError("BACKUP_INVALID_CONFIG", "backupDir and id are required");
  }
  if (typeof options.targetDir !== "string" || options.targetDir.length === 0) {
    throw new BackupError("BACKUP_INVALID_CONFIG", "targetDir is required");
  }
  const verified = verifyBackup(backupDir, id);
  if (!verified.ok) {
    throw new BackupError("BACKUP_CORRUPT", `backup ${id} failed verification: ${verified.mismatches.map((m) => m.name).join(", ")}`);
  }
  const targetDir = resolve(options.targetDir);
  const overwrite = options.overwrite === true;
  const planned = verified.manifest.files.map((file) => ({
    name: file.name,
    target: join(targetDir, file.name),
  }));
  if (!overwrite) {
    const clash = planned.find((file) => existsSync(file.target));
    if (clash) {
      throw new BackupError("BACKUP_RESTORE_CONFLICT", `target file already exists: ${clash.target}`);
    }
  }
  mkdirSync(targetDir, { recursive: true });
  for (const file of planned) {
    const source = join(verified.path, file.name);
    mkdirSync(dirname(file.target), { recursive: true });
    copyFileSync(source, file.target);
  }
  return {
    ok: true,
    id,
    targetDir,
    files: planned.map((file) => file.target),
    createdAt: verified.manifest.createdAt,
  };
}

export default {
  DEFAULT_BACKUP_KEEP_COUNT,
  DEFAULT_BACKUP_MAX_AGE_MS,
  BackupError,
  createBackup,
  listBackups,
  pruneBackups,
  verifyBackup,
  restoreBackup,
  sha256File,
};
