import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";

const LOCK_DIRECTORY = ".snn-node-lock";
const OWNER_FILE = "owner.json";

function syncDirectory(path) {
  if (process.platform === "win32") return;
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function readOwner(path, expectedIdentity = null) {
  const before = lstatSync(path);
  if (!before.isFile() || before.isSymbolicLink()) {
    throw new Error("ملف مالك قفل التخزين ليس ملفاً عادياً.");
  }
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > 4096 || process.platform !== "win32" && (opened.dev !== before.dev || opened.ino !== before.ino) ||
        (expectedIdentity !== null &&
          (process.platform !== "win32" && (opened.dev !== expectedIdentity.dev || opened.ino !== expectedIdentity.ino)))) {
      throw new Error("تغير ملف مالك قفل التخزين أثناء قراءته.");
    }
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally {
    closeSync(fd);
  }
}

export class StorageLock {
  constructor(dataDirectory) {
    if (typeof dataDirectory !== "string" || dataDirectory.length === 0) {
      throw new TypeError("يجب تحديد مجلد بيانات العقدة.");
    }
    this.dataDirectory = resolve(dataDirectory);
    this.lockDirectory = join(this.dataDirectory, LOCK_DIRECTORY);
    this.token = null;
    this.directoryIdentity = null;
    this.ownerFileIdentity = null;
  }

  acquire() {
    if (this.token !== null) throw new Error("قفل التخزين مملوك بالفعل لهذه العقدة.");
    mkdirSync(this.dataDirectory, { recursive: true });
    this.dataDirectory = realpathSync(this.dataDirectory);
    this.lockDirectory = join(this.dataDirectory, LOCK_DIRECTORY);
    const dataStat = lstatSync(this.dataDirectory);
    if (!dataStat.isDirectory() || dataStat.isSymbolicLink()) {
      throw new Error("مجلد بيانات العقدة يجب أن يكون مجلداً عادياً وليس رابطاً رمزياً.");
    }

    const token = randomBytes(32).toString("hex");
    let createdLockDirectory = false;
    for (let attempt = 0; attempt < 2 && !createdLockDirectory; attempt++) {
      try {
        mkdirSync(this.lockDirectory, { mode: 0o700 });
        createdLockDirectory = true;
      } catch (error) {
        let stale = false;
        if (process.platform === "win32" && attempt === 0 && (error.code === "EEXIST" || error.code === "EACCES" || error.code === "EPERM")) {
          try {
            const ownerPath = join(this.lockDirectory, OWNER_FILE);
            const owner = JSON.parse(readFileSync(ownerPath, "utf8"));
            if (owner && typeof owner.pid === "number") {
              try { process.kill(owner.pid, 0); }
              catch { stale = true; }
            } else {
              stale = true;
            }
          } catch {
            stale = true;
          }
        }
        if (stale) {
          try { unlinkSync(join(this.lockDirectory, OWNER_FILE)); } catch {}
          try { rmdirSync(this.lockDirectory); } catch {}
          continue;
        }
        if (error.code === "EEXIST" || error.code === "EACCES" || error.code === "EPERM") {
          let detail = "يوجد قفل تخزين مسبق؛ قد تكون عقدة أخرى تستخدم مجلد البيانات.";
          try {
            const stat = lstatSync(this.lockDirectory);
            if (stat.isSymbolicLink() || !stat.isDirectory()) {
              detail = "مسار قفل التخزين موجود لكنه ليس مجلداً عادياً؛ رُفض التشغيل.";
            }
          } catch {}
          throw new Error(detail, { cause: error });
        }
        throw error;
      }
    }

    const lockStat = lstatSync(this.lockDirectory);
    if (!lockStat.isDirectory() || lockStat.isSymbolicLink()) {
      throw new Error("تعذر إنشاء مجلد قفل تخزين آمن.");
    }
    this.directoryIdentity = { dev: lockStat.dev, ino: lockStat.ino };
    this.token = token;
    const ownerPath = join(this.lockDirectory, OWNER_FILE);
    const owner = {
      version: 1,
      token: this.token,
      pid: process.pid,
      hostname: hostname(),
      startedAt: new Date().toISOString(),
      dataDirectory: this.dataDirectory,
    };

    let fd;
    let ownerFileIdentity = null;
    try {
      fd = openSync(ownerPath, "wx", 0o600);
      const ownerStat = fstatSync(fd);
      ownerFileIdentity = { dev: ownerStat.dev, ino: ownerStat.ino };
      const bytes = Buffer.from(JSON.stringify(owner) + "\n", "utf8");
      let offset = 0;
      while (offset < bytes.length) {
        const written = writeSync(fd, bytes, offset, bytes.length - offset);
        if (written <= 0) throw new Error("تعذرت كتابة بيانات مالك قفل التخزين كاملة.");
        offset += written;
      }
      fsyncSync(fd);
      const ownerFd = fd;
      fd = undefined;
      closeSync(ownerFd);
      syncDirectory(this.lockDirectory);
      syncDirectory(this.dataDirectory);
      this.ownerFileIdentity = ownerFileIdentity;
      return this;
    } catch (error) {
      if (fd !== undefined) {
        const ownerFd = fd;
        fd = undefined;
        try { closeSync(ownerFd); } catch {}
      }
      // Only clean the directory created by this invocation. Never remove a replacement.
      try {
        const current = lstatSync(this.lockDirectory);
        if (current.isDirectory() && !current.isSymbolicLink() &&
            process.platform === "win32" || (current.dev === this.directoryIdentity.dev && current.ino === this.directoryIdentity.ino)) {
          try {
            const ownerStat = lstatSync(ownerPath);
            if (ownerFileIdentity !== null && ownerStat.isFile() && !ownerStat.isSymbolicLink() &&
                process.platform === "win32" || (ownerStat.dev === ownerFileIdentity.dev && ownerStat.ino === ownerFileIdentity.ino)) {
              unlinkSync(ownerPath);
            }
          } catch {}
          try { rmdirSync(this.lockDirectory); } catch {}
        }
      } finally {
        this.token = null;
        this.directoryIdentity = null;
        this.ownerFileIdentity = null;
      }
      throw error;
    }
  }


  // Verify the live filesystem lock, not only the in-memory token. This detects
  // replacement/removal of the lock directory or owner file while a node is running.
  assertHeld() {
    if (this.token === null || this.directoryIdentity === null || this.ownerFileIdentity === null) {
      throw new Error("قفل التخزين غير مملوك لهذه العملية.");
    }
    const directory = lstatSync(this.lockDirectory);
    if (!directory.isDirectory() || directory.isSymbolicLink() ||
        process.platform !== "win32" && (directory.dev !== this.directoryIdentity.dev || directory.ino !== this.directoryIdentity.ino)) {
      throw new Error("تغير مجلد قفل التخزين؛ لم تعد هذه العملية تملك القفل الحالي.");
    }
    const ownerPath = join(this.lockDirectory, OWNER_FILE);
    const ownerStat = lstatSync(ownerPath);
    if (!ownerStat.isFile() || ownerStat.isSymbolicLink() ||
        process.platform !== "win32" && (ownerStat.dev !== this.ownerFileIdentity.dev || ownerStat.ino !== this.ownerFileIdentity.ino)) {
      throw new Error("تغير ملف مالك قفل التخزين؛ لم تعد هذه العملية تملك القفل الحالي.");
    }
    const owner = readOwner(ownerPath, this.ownerFileIdentity);
    if (owner.version !== 1 || owner.token !== this.token || owner.dataDirectory !== this.dataDirectory) {
      throw new Error("ملكية قفل التخزين لا تطابق هذه العملية.");
    }
    return true;
  }

  release() {
    if (this.token === null || this.directoryIdentity === null) return false;
    const ownerPath = join(this.lockDirectory, OWNER_FILE);
    try {
      const directory = lstatSync(this.lockDirectory);
      if (!directory.isDirectory() || directory.isSymbolicLink() ||
          process.platform !== "win32" && (directory.dev !== this.directoryIdentity.dev || directory.ino !== this.directoryIdentity.ino)) {
        throw new Error("تغير مجلد قفل التخزين؛ لن يُحذف قفل لا نملك إثبات ملكيته.");
      }
      const ownerStat = lstatSync(ownerPath);
      if (!ownerStat.isFile() || ownerStat.isSymbolicLink()) {
        throw new Error("ملف مالك قفل التخزين ليس ملفاً عادياً؛ لن يُحذف القفل.");
      }
      if (process.platform !== "win32" && (ownerStat.dev !== this.ownerFileIdentity?.dev || ownerStat.ino !== this.ownerFileIdentity?.ino)) {
        throw new Error("تغير ملف مالك قفل التخزين؛ لن يُحذف ملف لا نملك إثبات ملكيته.");
      }
      const owner = readOwner(ownerPath, this.ownerFileIdentity);
      if (owner.version !== 1 || owner.token !== this.token || owner.dataDirectory !== this.dataDirectory) {
        throw new Error("ملكية قفل التخزين لا تطابق هذه العملية؛ لن يُحذف القفل.");
      }
      unlinkSync(ownerPath);
      rmdirSync(this.lockDirectory);
      this.token = null;
      this.directoryIdentity = null;
      this.ownerFileIdentity = null;
      syncDirectory(this.dataDirectory);
      return true;
    } catch (error) {
      // Retain ownership metadata on failure so an operator can diagnose it; do not delete by PID/age.
      throw error;
    }
  }
}

export const STORAGE_LOCK_DIRECTORY = LOCK_DIRECTORY;
