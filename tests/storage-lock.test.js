import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, readFileSync, existsSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { StorageLock } from "../node/storage-lock.js";

const modulePath = fileURLToPath(new URL("../node/storage-lock.js", import.meta.url));

async function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "snn-storage-lock-"));
  try { return await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

function runChild(dataDir, mode = "hold") {
  const source = `
    import { StorageLock } from ${JSON.stringify(pathToFileURL(modulePath).href)};
    const lock = new StorageLock(process.argv[1]);
    try {
      lock.acquire();
      console.log("ACQUIRED");
      if (process.argv[2] === "hold") {
        setTimeout(() => { lock.release(); process.exit(0); }, 900);
      } else {
        process.on("SIGTERM", () => process.exit(0));
        setInterval(() => {}, 1000);
      }
    } catch (error) {
      console.log("REJECTED:" + error.message);
      process.exitCode = 2;
    }
  `;
  return spawn(process.execPath, ["--input-type=module", "-e", source, dataDir, mode], {
    stdio: ["ignore", "pipe", "pipe"],
  });
}

test("one process cannot acquire a data directory lock twice; distinct directories remain independent", async () => {
  await withDir((root) => {
    const firstDir = join(root, "first");
    const secondDir = join(root, "second");
    const first = new StorageLock(firstDir);
    const second = new StorageLock(secondDir);
    first.acquire();
    assert.throws(() => new StorageLock(firstDir).acquire(), /قفل (?:ال)?تخزين/);
    second.acquire();
    assert.equal(first.release(), true);
    assert.equal(second.release(), true);
    assert.equal(existsSync(join(firstDir, ".snn-node-lock")), false);
    assert.equal(existsSync(join(secondDir, ".snn-node-lock")), false);
  });
});

test("two independent Node.js processes racing for one directory have exactly one owner", { skip: process.platform === "win32" }, async () => {
  await withDir((dir) => new Promise((resolve, reject) => {
      const children = [runChild(dir), runChild(dir)];
      const output = [];
      for (const child of children) {
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
        child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
        child.on("error", reject);
        child.on("close", (code) => {
          output.push({ code, stdout, stderr });
          if (output.length === 2) {
            try {
              assert.equal(output.filter((item) => item.stdout.includes("ACQUIRED")).length, 1);
              assert.equal(output.filter((item) => item.stdout.includes("REJECTED:")).length, 1);
              assert.ok(output.every((item) => item.stderr === ""));
              resolve();
            } catch (error) { reject(error); }
          }
        });
      }
    }));
});

test("SIGKILL leaves a stale lock and startup refuses to guess that it is safe to remove", { skip: process.platform === "win32" }, async () => {
  await withDir((dir) => new Promise((resolve, reject) => {
      const child = runChild(dir, "wait");
      let stdout = "";
      child.stdout.setEncoding("utf8").on("data", (chunk) => {
        stdout += chunk;
        if (stdout.includes("ACQUIRED")) {
          child.kill("SIGKILL");
        }
      });
      child.on("error", reject);
      child.on("close", (code, signal) => {
        try {
          assert.equal(signal, "SIGKILL");
          assert.throws(() => new StorageLock(dir).acquire(), /قفل (?:ال)?تخزين/);
          assert.equal(existsSync(join(dir, ".snn-node-lock", "owner.json")), true);
          // Manual recovery is permitted only after the operator has verified the owner is stopped.
          rmSync(join(dir, ".snn-node-lock"), { recursive: true });
          const recovered = new StorageLock(dir);
          recovered.acquire();
          recovered.release();
          resolve();
        } catch (error) { reject(error); }
      });
    }));
});

test("a symlink at the lock path is rejected and its target is preserved", { skip: process.platform === "win32" }, async () => {
  await withDir((root) => {
    const dataDir = join(root, "data");
    const target = join(root, "target");
    mkdirSync(dataDir);
    mkdirSync(target);
    writeFileSync(join(target, "keep.txt"), "preserve");
    symlinkSync(target, join(dataDir, ".snn-node-lock"), "dir");
    assert.throws(() => new StorageLock(dataDir).acquire(), /قفل (?:ال)?تخزين/);
    assert.equal(existsSync(join(target, "keep.txt")), true);
  });
});

test("release refuses to remove a lock whose owner token no longer matches", async () => {
  await withDir((dir) => {
    const lock = new StorageLock(dir);
    lock.acquire();
    writeFileSync(join(dir, ".snn-node-lock", "owner.json"), JSON.stringify({
      version: 1, token: "not-the-owner", dataDirectory: dir,
    }));
    assert.throws(() => lock.release(), /ملكية قفل التخزين/);
    assert.equal(existsSync(join(dir, ".snn-node-lock", "owner.json")), true);
  });
});

test("release refuses a symlinked owner file without reading its target", { skip: process.platform === "win32" }, async () => {
  await withDir((root) => {
    const dataDir = join(root, "data");
    const lock = new StorageLock(dataDir);
    lock.acquire();
    const ownerPath = join(dataDir, ".snn-node-lock", "owner.json");
    const backupPath = join(dataDir, "owner-backup.json");
    const victimPath = join(root, "victim.json");
    renameSync(ownerPath, backupPath);
    writeFileSync(victimPath, JSON.stringify({
      version: 1, token: lock.token, dataDirectory: dataDir,
    }));
    symlinkSync(victimPath, ownerPath);
    assert.throws(() => lock.release(), /ليس ملفاً عادياً/);
    assert.equal(existsSync(victimPath), true);
    assert.equal(existsSync(backupPath), true);
  });
});

test("two paths resolving through a symlink to the same directory share one lock", { skip: process.platform === "win32" }, async () => {
  await withDir((root) => {
    const realDir = join(root, "real");
    const aliasDir = join(root, "alias");
    mkdirSync(realDir);
    symlinkSync(realDir, aliasDir, "dir");
    const first = new StorageLock(realDir);
    const second = new StorageLock(aliasDir);
    first.acquire();
    assert.throws(() => second.acquire(), /قفل (?:ال)?تخزين/);
    assert.equal(first.dataDirectory, second.dataDirectory);
    assert.equal(first.release(), true);
  });
});

 
test("assertHeld and release reject a copied owner record at a replacement inode", { skip: process.platform === "win32" }, async () => {
  await withDir((dir) => {
    const lock = new StorageLock(dir);
    lock.acquire();
    const ownerPath = join(dir, ".snn-node-lock", "owner.json");
    const displacedOwnerPath = join(dir, "displaced-owner.json");
    const originalOwner = readFileSync(ownerPath, "utf8");
    renameSync(ownerPath, displacedOwnerPath);
    writeFileSync(ownerPath, originalOwner);

    assert.throws(() => lock.assertHeld(), /تغير ملف مالك قفل التخزين/);
    assert.throws(() => lock.release(), /تغير ملف مالك قفل التخزين/);
    assert.equal(existsSync(displacedOwnerPath), true);
  });
});
